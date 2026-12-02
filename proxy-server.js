import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import {
  CacheManager,
  DEFAULT_CONFIG,
  mergeConfig,
  bareModelId,
  buildCreatePlan,
  parseTargetPath,
  sha256,
} from './cache-manager.js'
import { Store, createDebugHandler } from './debug-api.js'

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'expect',
  'host',
  'content-length',
  'accept-encoding',
])

const RESPONSE_DROP = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive'])

const STATE_FILE = 'state.json'
const ERROR_FILE = 'errors.jsonl'

function filterSearch(search) {
  if (!search) return ''
  const params = new URLSearchParams(search)
  params.delete('key')
  const query = params.toString()
  return query ? '?' + query : ''
}

function apiKeyOf(headers, search) {
  const header = headers && headers['x-goog-api-key']
  if (header) return String(header)
  try {
    return new URLSearchParams(search || '').get('key') || ''
  } catch {
    return ''
  }
}

function upstreamBase(config) {
  if (!config.upstreamBaseUrl) return null
  return parseUpstream(config.upstreamBaseUrl)
}

function parseUpstream(raw) {
  const url = new URL(raw)
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    basePath: url.pathname.replace(/\/$/, ''),
  }
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/** Resolve the upstream for one request: an allow-listed header may override the default. */
function resolveUpstream(request, config, defaultBase, warn) {
  const headerName = config.upstreamHeader || 'x-gemini-upstream'
  const raw = request.headers && request.headers[headerName]
  if (!raw) return defaultBase
  let url
  try {
    url = new URL(String(raw))
  } catch {
    warn('UPSTREAM_NOT_ALLOWED', `ignored ${headerName}: not a valid URL`)
    return defaultBase
  }
  const loopback = isLoopbackHost(url.hostname)
  const allowedHost =
    (Array.isArray(config.upstreamAllowlist) && config.upstreamAllowlist.includes(url.hostname)) ||
    (config.allowLoopbackUpstream && loopback)
  const allowedProtocol = url.protocol === 'https:' || (loopback && url.protocol === 'http:')
  if (!allowedHost || !allowedProtocol) {
    warn('UPSTREAM_NOT_ALLOWED', `ignored ${headerName}: ${url.hostname} not allow-listed`)
    return defaultBase
  }
  return parseUpstream(url.toString())
}

function targetUrl(base, parsed) {
  return `${base.protocol}//${base.hostname}:${base.port}${base.basePath}${parsed.pathname}${filterSearch(parsed.search)}`
}

/** Read a bounded request body; null when the limit is exceeded or the socket errors. */
function collectBody(request, limit) {
  return new Promise((resolve) => {
    let size = 0
    let tooBig = false
    const chunks = []
    request.on('data', (chunk) => {
      if (tooBig) return
      size += chunk.length
      if (size > limit) {
        tooBig = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks)))
    request.on('error', () => resolve(null))
  })
}

function buildRequestHeaders(incoming, apiKey, upstreamHeader) {
  const headers = {}
  const internal = String(upstreamHeader || 'x-gemini-upstream').toLowerCase()
  for (const [key, value] of Object.entries(incoming || {})) {
    const lower = key.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower === internal) continue
    headers[key] = value
  }
  if (apiKey) headers['x-goog-api-key'] = apiKey
  return headers
}

function describeError(error) {
  if (!error) return 'unknown error'
  const cause = error.cause
  const code = cause && (cause.code || cause.errno)
  const message = cause && cause.message ? `${error.message}: ${cause.message}` : error.message
  return code ? `${code} ${message}` : String(message || error)
}

async function pipeFetchResponse(response, res, controller) {
  const headers = {}
  for (const [key, value] of response.headers) {
    if (RESPONSE_DROP.has(key.toLowerCase())) continue
    headers[key] = value
  }
  res.writeHead(response.status, headers)
  if (!response.body) {
    res.end()
    return
  }
  const stream = Readable.fromWeb(response.body)
  stream.on('error', () => res.destroy())
  res.on('close', () => {
    if (!res.writableEnded) {
      try {
        controller.abort()
      } catch {
        /* ignore */
      }
      stream.destroy()
    }
  })
  stream.pipe(res)
}

export function startProxy(userConfig = {}, runtime = {}) {
  const config = mergeConfig(DEFAULT_CONFIG, userConfig)
  const clock = () => Date.now()
  const store = new Store(config, clock)
  const manager = new CacheManager(config)
  const debug = createDebugHandler({ store, manager, config, actions: runtime.actions })
  const defaultBase = upstreamBase(config)
  const pendingCreates = new Set()
  const warned = new Set()
  let createQueue = Promise.resolve()

  function warnOnce(code, message) {
    if (warned.has(message)) return
    warned.add(message)
    store.logError(code, message, {})
  }

  function persist() {
    store.saveState({ ...manager.snapshot() })
  }

  async function fetchUpstream(url, method, headers, body, signal) {
    return fetch(url, { method, headers, body, signal })
  }

  function delay(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      if (timer.unref) timer.unref()
    })
  }

  async function createCache(modelId, body, plan, apiKey, base) {
    const payload = {
      model: bareModelId(modelId),
      contents: plan.cacheContents,
      ttl: String(config.ttlSeconds) + 's',
    }
    if (body.systemInstruction) payload.systemInstruction = body.systemInstruction
    if (body.tools) payload.tools = body.tools
    if (body.toolConfig) payload.toolConfig = body.toolConfig
    const headers = { 'content-type': 'application/json' }
    if (apiKey) headers['x-goog-api-key'] = apiKey
    const url = `${base.protocol}//${base.hostname}:${base.port}${base.basePath}/cachedContents`
    const requestBody = JSON.stringify(payload)
    let response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetchUpstream(url, 'POST', headers, requestBody, AbortSignal.timeout(config.createTimeoutMs))
        break
      } catch (error) {
        if (attempt >= 1) throw error
        store.logError('CACHE_RETRY', describeError(error), { model: modelId })
        await delay(2000)
      }
    }
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (response.status !== 200 || !json || !json.name) {
      store.logError('CACHE_CREATE_FAILED', 'cachedContents create failed', {
        model: modelId,
        status: response.status,
        reason: json && json.error ? String(json.error.message || '').slice(0, 160) : String(text).slice(0, 160),
      })
      return
    }
    const expiresAt = json.expireTime ? Date.parse(json.expireTime) : clock() + config.ttlSeconds * 1000
    manager.addRecord({
      name: json.name,
      model: modelId,
      systemHash: plan.systemHash,
      toolsHash: plan.toolsHash,
      toolConfigHash: plan.toolConfigHash,
      chain: plan.chain,
      tokens: (json.usageMetadata && json.usageMetadata.totalTokenCount) || 0,
      expiresAt,
    })
    persist()
    store.trace('create', {
      model: modelId,
      messages: plan.chain.length,
      tokens: (json.usageMetadata && json.usageMetadata.totalTokenCount) || 0,
    })
  }

  function enqueueCreate(modelId, body, apiKey, base) {
    const plan = buildCreatePlan(modelId, body)
    if (!plan) return
    const key = sha256(modelId + '|' + plan.chain.join('|')).slice(0, 16)
    if (pendingCreates.has(key)) return
    pendingCreates.add(key)
    createQueue = createQueue.then(async () => {
      try {
        // Let the generation upload finish first: two big concurrent uploads trip TLS resets.
        await delay(config.createDelayMs)
        const engaged = manager.noteRebuild()
        if (engaged) store.logError('THRASH_BACKOFF', 'too many cache rebuilds in the window', { model: modelId })
        await createCache(modelId, body, plan, apiKey, base)
      } catch (error) {
        store.logError('CACHE_CREATE_FAILED', describeError(error), { model: modelId })
      } finally {
        pendingCreates.delete(key)
      }
    })
  }

  async function forward(request, response, parsed, apiKey, payload, controller, base, meta = {}) {
    const attempt = meta.attempt || 0
    let upstream
    try {
      upstream = await fetchUpstream(
        targetUrl(base, parsed),
        'POST',
        buildRequestHeaders(request.headers, apiKey, config.upstreamHeader),
        payload,
        controller.signal,
      )
    } catch (error) {
      if (controller.signal.aborted) {
        response.destroy()
        return
      }
      if (attempt < config.upstreamRetries) {
        store.logError('UPSTREAM_RETRY', describeError(error), {
          path: parsed.pathname,
          model: parsed.model,
          reason: `attempt ${attempt + 1}`,
        })
        await delay(config.retryDelayMs)
        return forward(request, response, parsed, apiKey, payload, controller, base, { ...meta, attempt: attempt + 1 })
      }
      store.logError('UPSTREAM_ERROR', describeError(error), { path: parsed.pathname, model: parsed.model, attempt: attempt + 1 })
      if (!response.headersSent) {
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'upstream error' }))
      } else {
        response.destroy()
      }
      return
    }

    if (meta.record && (upstream.status === 400 || upstream.status === 404)) {
      store.logError('CACHE_GONE', 'upstream rejected cachedContent', {
        path: parsed.pathname,
        model: parsed.model,
        status: upstream.status,
        hash8: manager.recordHash8(meta.record),
      })
      manager.invalidate(meta.record.id)
      persist()
      try {
        if (upstream.body) await upstream.body.cancel()
      } catch {
        /* ignore */
      }
      if (meta.retryBuffer) {
        await forward(request, response, parsed, apiKey, meta.retryBuffer, controller, base, {})
      } else if (!response.headersSent) {
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'upstream rejected cached content' }))
      }
      return
    }

    await pipeFetchResponse(upstream, response, controller)
  }

  async function handleGenerate(request, response, parsed, base) {
    const apiKey = apiKeyOf(request.headers, parsed.search)
    const controller = new AbortController()
    request.on('aborted', () => controller.abort())

    const chunks = []
    let size = 0
    let tooBig = false
    let aborted = false

    await new Promise((resolve) => {
      request.on('data', (chunk) => {
        if (aborted) return
        size += chunk.length
        if (size > config.hardMaxBodyBytes) {
          aborted = true
          store.logError('BIG_BODY_ABORT', 'request body exceeds the hard cap', {
            path: parsed.pathname,
            model: parsed.model,
          })
          response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: 'request body too large' }))
          request.destroy()
          resolve()
          return
        }
        if (size > config.maxBodyBytes && !tooBig) {
          tooBig = true
          store.logError('BIG_BODY_SKIP', 'request body exceeds maxBodyBytes; caching skipped', {
            path: parsed.pathname,
            model: parsed.model,
          })
        }
        chunks.push(chunk)
      })
      request.on('end', resolve)
      request.on('error', (error) => {
        store.logError('REQUEST_ERROR', describeError(error), { path: parsed.pathname })
        resolve()
      })
    })

    if (aborted) return
    const buffer = Buffer.concat(chunks)

    let body = null
    if (!tooBig) {
      try {
        body = JSON.parse(buffer.toString('utf8'))
      } catch {
        body = null
      }
    }

    if (!body) {
      if (!tooBig) store.logError('JSON_PARSE', 'request body is not valid JSON', { path: parsed.pathname, model: parsed.model })
      persist()
      await forward(request, response, parsed, apiKey, buffer, controller, base, {})
      return
    }

    const decision = manager.plan(parsed.model, body)
    store.trace('plan', { model: parsed.model, action: decision.action, reason: decision.reason })
    persist()

    if (decision.action === 'hit') {
      const rewritten = { ...body, contents: decision.tail, cachedContent: decision.record.name }
      delete rewritten.systemInstruction
      delete rewritten.tools
      delete rewritten.toolConfig
      const payload = Buffer.from(JSON.stringify(rewritten))
      if (decision.rebuild) {
        enqueueCreate(parsed.model, body, apiKey, base)
        store.trace('rebuild', { model: parsed.model, reason: decision.rebuildReason, tailTokens: decision.tailTokens })
      }
      await forward(request, response, parsed, apiKey, payload, controller, base, {
        record: decision.record,
        retryBuffer: buffer,
      })
      return
    }

    if (decision.action === 'create') enqueueCreate(parsed.model, body, apiKey, base)
    await forward(request, response, parsed, apiKey, buffer, controller, base, {})
  }

  async function handle(request, response) {
    try {
      if (await debug(request, response)) return
      const parsed = parseTargetPath(request.url)
      const base = resolveUpstream(request, config, defaultBase, warnOnce)
      if (!base) {
        store.logError('NO_UPSTREAM', 'set upstreamBaseUrl or send ' + (config.upstreamHeader || 'x-gemini-upstream'), { path: parsed.pathname })
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'no upstream configured' }))
        return
      }
      if (request.method !== 'POST' || !parsed.target) {
        const controller = new AbortController()
        request.on('aborted', () => controller.abort())
        let payload = null
        if (request.method === 'POST') {
          payload = await collectBody(request, config.hardMaxBodyBytes)
          if (payload === null) {
            store.logError('BODY_TOO_LARGE', 'non-generateContent body exceeds the hard limit', { path: parsed.pathname })
            response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ error: 'request body too large' }))
            return
          }
        }
        let upstream
        try {
          upstream = await fetchUpstream(
            targetUrl(base, parsed),
            request.method || 'GET',
            buildRequestHeaders(request.headers, apiKeyOf(request.headers, parsed.search), config.upstreamHeader),
            payload,
            controller.signal,
          )
        } catch (error) {
          store.logError('UPSTREAM_ERROR', describeError(error), { path: parsed.pathname })
          if (!response.headersSent) {
            response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ error: 'upstream error' }))
          } else {
            response.destroy()
          }
          return
        }
        await pipeFetchResponse(upstream, response, controller)
        return
      }
      await handleGenerate(request, response, parsed, base)
    } catch (error) {
      store.logError('HANDLER_ERROR', describeError(error), {})
      if (!response.headersSent) {
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'proxy handler error' }))
      } else {
        response.destroy()
      }
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      store.logError('HANDLER_ERROR', describeError(error), {})
      try {
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: 'proxy handler error' }))
        } else {
          response.destroy()
        }
      } catch {
        /* ignore */
      }
    })
  })

  const listening = new Promise((resolve) => {
    server.once('listening', () => resolve(true))
    server.once('error', (error) => {
      const code = error && error.code === 'EADDRINUSE' ? 'EADDRINUSE' : 'SERVER_ERROR'
      store.logError(code, describeError(error), {})
      resolve(false)
    })
  })
  server.listen(config.port, config.host)

  persist()

  return {
    server,
    manager,
    store,
    config,
    port: config.port,
    listening,
    close() {
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      } catch {
        /* ignore */
      }
      try {
        server.close()
      } catch {
        /* ignore */
      }
      try {
        store.close()
      } catch {
        /* ignore */
      }
    },
  }
}

function printFile(dir, name, tailLines) {
  const file = path.join(dir, name)
  if (!fs.existsSync(file)) {
    console.log('not found: ' + file)
    return
  }
  const text = fs.readFileSync(file, 'utf8')
  if (!tailLines) {
    console.log(text)
    return
  }
  const lines = text.split(/\r?\n/).filter(Boolean)
  console.log(lines.slice(-tailLines).join('\n'))
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  const dir = process.env.GEMINI_CACHE_DIR || DEFAULT_CONFIG.logDir
  if (process.argv.includes('--status')) {
    printFile(dir, STATE_FILE)
    process.exit(0)
  }
  if (process.argv.includes('--tail-errors')) {
    printFile(dir, ERROR_FILE, 20)
    process.exit(0)
  }
  const handle = startProxy({
    logDir: dir,
    port: Number(process.env.GEMINI_CACHE_PORT || DEFAULT_CONFIG.port),
  })
  handle.listening.then((ok) => {
    if (ok) console.log(`[gemini-cache] listening on http://${handle.config.host}:${handle.config.port}`)
    else console.log('[gemini-cache] failed to listen (see errors.jsonl)')
  })
}
