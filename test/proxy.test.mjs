import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startProxy } from '../proxy-server.js'
import { startMockUpstream } from './mock-upstream.mjs'
import { makeBody, tempDir, cleanup, waitFor } from './helpers.mjs'

const msg = (role, text) => ({ role, parts: [{ text }] })

async function setup(overrides = {}) {
  const mock = await startMockUpstream()
  const dir = tempDir()
  const { actions, ...config } = overrides
  const handle = startProxy({
    upstreamBaseUrl: mock.url,
    logDir: dir,
    port: 0,
    minPrefixTokens: 50,
    tailTokens: 500,
    ttlSeconds: 60,
    refreshBeforeSeconds: 0,
    createDelayMs: 0,
    ...config,
  }, { actions })
  await handle.listening
  const port = handle.server.address().port
  return { mock, dir, handle, port, close: async () => { handle.close(); await mock.close(); cleanup(dir) } }
}

function post(port, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': 'test-key',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    request.on('error', reject)
    request.end(payload)
  })
}

function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    request.on('error', reject)
    request.end()
  })
}

function options(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'OPTIONS', headers }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    request.on('error', reject)
    request.end()
  })
}

const GEN = '/models/google/gemini-3.8-flash:generateContent'

test('short request is passed through without creating a cache', async () => {
  const ctx = await setup()
  try {
    const res = await post(ctx.port, GEN, { contents: [msg('user', 'hi')] })
    assert.equal(res.status, 200)
    assert.equal(ctx.mock.state.created.length, 0)
    const forwarded = ctx.mock.state.requests.find((item) => item.url.includes(':generateContent'))
    assert.equal(forwarded.body.cachedContent, undefined)
  } finally {
    await ctx.close()
  }
})

test('large request creates a cache and forwards the original body', async () => {
  const ctx = await setup()
  try {
    const { body } = makeBody({ pairs: 3 })
    const res = await post(ctx.port, GEN, body)
    assert.equal(res.status, 200)
    assert.ok(await waitFor(() => ctx.mock.state.created.length === 1))

    const created = ctx.mock.state.created[0].body
    assert.equal(created.model, 'google/gemini-3.8-flash')
    assert.equal(created.ttl, '60s')
    assert.equal(created.contents.length, 6)
    assert.ok(created.systemInstruction)
    assert.ok(created.tools)
    assert.ok(created.toolConfig)

    const forwarded = ctx.mock.state.requests.find((item) => item.url.includes(':generateContent'))
    assert.equal(forwarded.body.cachedContent, undefined)
    assert.equal(forwarded.body.contents.length, 6)
  } finally {
    await ctx.close()
  }
})

test('second request hits the cache and sends only the tail', async () => {
  const ctx = await setup()
  try {
    const first = makeBody({ pairs: 3 })
    await post(ctx.port, GEN, first.body)
    assert.ok(await waitFor(() => ctx.mock.state.created.length === 1))

    const second = makeBody({ pairs: 3 })
    second.body.contents.push(msg('user', 'q4'), msg('model', 'a4'))
    const res = await post(ctx.port, GEN, second.body)
    assert.equal(res.status, 200)

    const forwarded = ctx.mock.state.requests.filter((item) => item.url.includes(':generateContent')).at(-1)
    assert.ok(forwarded.body.cachedContent)
    assert.equal(forwarded.body.contents.length, 2)
    assert.equal(forwarded.body.systemInstruction, undefined)
    assert.equal(forwarded.body.tools, undefined)
    assert.equal(forwarded.body.toolConfig, undefined)
    assert.equal(ctx.mock.state.created.length, 1)
  } finally {
    await ctx.close()
  }
})

test('changed prefix falls back to passthrough and rebuilds', async () => {
  const ctx = await setup()
  try {
    const first = makeBody({ pairs: 3 })
    await post(ctx.port, GEN, first.body)
    assert.ok(await waitFor(() => ctx.mock.state.created.length === 1))

    const changed = makeBody({ pairs: 3 })
    changed.body.contents[0].parts[0].text = 'CHANGED HEAD'
    await post(ctx.port, GEN, changed.body)
    assert.ok(await waitFor(() => ctx.mock.state.created.length === 2))

    const forwarded = ctx.mock.state.requests.filter((item) => item.url.includes(':generateContent')).at(-1)
    assert.equal(forwarded.body.cachedContent, undefined)
  } finally {
    await ctx.close()
  }
})

test('upstream 400 on cached content retries the original body', async () => {
  const ctx = await setup()
  try {
    const first = makeBody({ pairs: 3 })
    await post(ctx.port, GEN, first.body)
    assert.ok(await waitFor(() => ctx.mock.state.created.length === 1))
    ctx.mock.state.validCaches.clear()

    const second = makeBody({ pairs: 3 })
    second.body.contents.push(msg('user', 'q4'), msg('model', 'a4'))
    const res = await post(ctx.port, GEN, second.body)
    assert.equal(res.status, 200)

    const forwarded = ctx.mock.state.requests.filter((item) => item.url.includes(':generateContent')).at(-1)
    assert.equal(forwarded.body.cachedContent, undefined)
    assert.equal(ctx.mock.state.created.length, 1)

    const errors = fs.readFileSync(path.join(ctx.dir, 'errors.jsonl'), 'utf8')
    assert.match(errors, /CACHE_GONE/)
    assert.equal(ctx.handle.manager.records.length, 0)
  } finally {
    await ctx.close()
  }
})

test('models outside the whitelist and gemini 4 are passed through', async () => {
  const ctx = await setup({ models: ['google/gemini-3.8-flash', 'google/gemini-4-hydrogen'] })
  try {
    const other = makeBody({ pairs: 3 })
    await post(ctx.port, '/models/some-other-model:generateContent', other.body)
    const gemini4 = makeBody({ pairs: 3 })
    await post(ctx.port, '/models/google/gemini-4-hydrogen:generateContent', gemini4.body)
    assert.equal(ctx.mock.state.created.length, 0)
  } finally {
    await ctx.close()
  }
})

test('oversized bodies stream through without caching', async () => {
  const ctx = await setup({ maxBodyBytes: 200 })
  try {
    const big = makeBody({ pairs: 6 })
    const res = await post(ctx.port, GEN, big.body)
    assert.equal(res.status, 200)
    const forwarded = ctx.mock.state.requests.filter((item) => item.url.includes(':generateContent')).at(-1)
    assert.equal(forwarded.body.contents.length, 12)
    assert.equal(ctx.mock.state.created.length, 0)
    const errors = fs.readFileSync(path.join(ctx.dir, 'errors.jsonl'), 'utf8')
    assert.match(errors, /BIG_BODY_SKIP/)
  } finally {
    await ctx.close()
  }
})

test('debug API serves status on loopback and rejects foreign hosts', async () => {
  const ctx = await setup()
  try {
    const status = await get(ctx.port, '/__gemini-cache/status')
    assert.equal(status.status, 200)
    assert.equal(status.headers['access-control-allow-origin'], undefined)
    const payload = JSON.parse(status.text)
    assert.equal(payload.schemaVersion, 1)
    assert.ok(payload.stats)

    const blocked = await get(ctx.port, '/__gemini-cache/status', { host: 'evil.example' })
    assert.equal(blocked.status, 403)
  } finally {
    await ctx.close()
  }
})

test('query strings never reach the error log', async () => {
  const ctx = await setup()
  try {
    await post(ctx.port, '/models/google/gemini-3.8-flash:generateContent?key=SECRET123&alt=sse', '{not json')
    assert.ok(await waitFor(() => fs.existsSync(path.join(ctx.dir, 'errors.jsonl'))))
    const errors = fs.readFileSync(path.join(ctx.dir, 'errors.jsonl'), 'utf8')
    assert.match(errors, /JSON_PARSE/)
    assert.equal(errors.includes('SECRET123'), false)
  } finally {
    await ctx.close()
  }
})

test('allow-listed upstream header routes the request and is stripped', async () => {
  const ctx = await setup()
  const alt = await startMockUpstream()
  try {
    const { body } = makeBody({ pairs: 3 })
    await post(ctx.port, GEN, body, { 'x-gemini-upstream': alt.url })
    assert.ok(await waitFor(() => alt.state.requests.length > 0))
    const forwarded = alt.state.requests.find((item) => item.url.includes(':generateContent'))
    assert.ok(forwarded)
    assert.equal(forwarded.headers['x-gemini-upstream'], undefined)
    assert.equal(ctx.mock.state.requests.filter((item) => item.url.includes(':generateContent')).length, 0)
  } finally {
    await alt.close()
    await ctx.close()
  }
})

test('non allow-listed upstream header falls back to the default upstream', async () => {
  const ctx = await setup()
  try {
    await post(ctx.port, GEN, makeBody({ pairs: 3 }).body, { 'x-gemini-upstream': 'https://evil.example/gemini/v1beta' })
    assert.ok(await waitFor(() => ctx.mock.state.requests.length > 0))
    const errors = fs.readFileSync(path.join(ctx.dir, 'errors.jsonl'), 'utf8')
    assert.match(errors, /UPSTREAM_NOT_ALLOWED/)
  } finally {
    await ctx.close()
  }
})

test('retries once after a transient upstream reset', async () => {
  const ctx = await setup()
  try {
    ctx.mock.state.failFirst = 1
    const res = await post(ctx.port, GEN, makeBody({ pairs: 3 }).body)
    assert.equal(res.status, 200)
    const errors = fs.readFileSync(path.join(ctx.dir, 'errors.jsonl'), 'utf8')
    assert.match(errors, /UPSTREAM_RETRY/)
  } finally {
    await ctx.close()
  }
})

test('management API exposes host actions and requires the guard header', async () => {
  const calls = []
  const actions = {
    available: () => true,
    scan: async () => ({
      schemaVersion: 1,
      sources: [{ name: 'gemini-native', baseURL: 'https://gateway.example.com/gemini/v1beta', models: ['google/gemini-3.8-flash'], mirrored: false }],
      proxies: [],
    }),
    apply: async (names) => {
      calls.push(['apply', names])
      return { added: names.length }
    },
    remove: async () => {
      calls.push(['remove'])
      return { removed: 1 }
    },
  }
  const ctx = await setup({ actions })
  try {
    const status = await get(ctx.port, '/__gemini-cache/manage/status')
    assert.equal(status.status, 200)
    assert.equal(JSON.parse(status.text).available, true)

    const scan = await get(ctx.port, '/__gemini-cache/manage/scan')
    assert.equal(JSON.parse(scan.text).sources.length, 1)

    const blocked = await post(ctx.port, '/__gemini-cache/manage/apply', JSON.stringify({ names: ['gemini-native'] }))
    assert.equal(blocked.status, 403)

    const applied = await post(ctx.port, '/__gemini-cache/manage/apply', JSON.stringify({ names: ['gemini-native'] }), { 'x-gemini-cache': '1' })
    assert.equal(applied.status, 200)
    assert.deepEqual(calls[0], ['apply', ['gemini-native']])

    const removed = await post(ctx.port, '/__gemini-cache/manage/remove', '{}', { 'x-gemini-cache': '1' })
    assert.equal(removed.status, 200)
    assert.equal(calls[1][0], 'remove')
  } finally {
    await ctx.close()
  }
})

test('management CORS echoes loopback origins only', async () => {
  const ctx = await setup({
    actions: { available: () => true, scan: async () => ({ sources: [], proxies: [] }), apply: async () => ({}), remove: async () => ({}) },
  })
  try {
    const allowed = await options(ctx.port, '/__gemini-cache/manage/apply', {
      origin: 'http://127.0.0.1:5173',
      'access-control-request-method': 'POST',
    })
    assert.equal(allowed.status, 204)
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://127.0.0.1:5173')

    const denied = await options(ctx.port, '/__gemini-cache/manage/apply', {
      origin: 'https://evil.example',
      'access-control-request-method': 'POST',
    })
    assert.equal(denied.status, 403)

    const opaque = await options(ctx.port, '/__gemini-cache/manage/apply', {
      origin: 'null',
      'access-control-request-method': 'POST',
    })
    assert.equal(opaque.status, 403)
  } finally {
    await ctx.close()
  }
})

test('non-generateContent POST bodies reach the upstream', async () => {
  const ctx = await setup()
  try {
    const res = await post(ctx.port, '/models/google/gemini-3.8-flash:countTokens', JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }))
    assert.equal(res.status, 404)
    const forwarded = ctx.mock.state.requests.find((item) => item.url.includes('countTokens'))
    assert.ok(forwarded)
    assert.equal(forwarded.body.contents[0].parts[0].text, 'hello')
  } finally {
    await ctx.close()
  }
})

test('management UI page is served from the proxy itself', async () => {
  const ctx = await setup()
  try {
    const res = await get(ctx.port, '/__gemini-cache/ui')
    assert.equal(res.status, 200)
    assert.match(String(res.headers['content-type']), /text\/html/)
    assert.match(res.text, /Gemini 缓存代理/)
    assert.match(res.text, /缓存剩余时间/)
    assert.match(res.text, /renderCountdowns/)
  } finally {
    await ctx.close()
  }
})

test('SSE responses are streamed back unchanged', async () => {
  const ctx = await setup()
  try {
    const res = await post(ctx.port, '/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse', {
      contents: [msg('user', 'hi')],
    })
    assert.equal(res.status, 200)
    assert.match(String(res.headers['content-type']), /text\/event-stream/)
    assert.match(res.text, /data:/)
  } finally {
    await ctx.close()
  }
})
