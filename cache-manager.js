import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONFIG = {
  enabled: true,
  host: '127.0.0.1',
  port: 18787,
  upstreamBaseUrl: '',
  upstreamHeader: 'x-gemini-upstream',
  upstreamAllowlist: [],
  allowLoopbackUpstream: true,
  models: ['google/gemini-3.8-flash'],
  ttlSeconds: 2100,
  refreshBeforeSeconds: 300,
  tailTokens: 20000,
  minPrefixTokens: 10000,
  maxRecords: 3,
  logDir: path.join(os.homedir(), '.dsh-gemini-cache'),
  notifyAgent: true,
  debugTrace: false,
  createTimeoutMs: 60000,
  createDelayMs: 3000,
  upstreamRetries: 1,
  retryDelayMs: 800,
  maxBodyBytes: 8 * 1024 * 1024,
  hardMaxBodyBytes: 32 * 1024 * 1024,
  thrashWindowMs: 10 * 60 * 1000,
  thrashMaxRebuilds: 3,
  thrashBackoffMs: 30 * 60 * 1000,
  expireSafetyMs: 60000,
}

export function mergeConfig(base, patch) {
  const out = { ...(base || {}) }
  for (const [key, value] of Object.entries(patch || {})) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/** Rough token estimate without a tokenizer: ASCII ~4 chars/token, non-ASCII ~0.9 tokens/char. */
export function estimateTokens(text) {
  if (!text) return 0
  let ascii = 0
  let other = 0
  for (const ch of String(text)) {
    if (ch.codePointAt(0) < 128) ascii++
    else other++
  }
  return Math.ceil(ascii / 4 + other * 0.9)
}

/** Deterministic JSON: object keys sorted recursively, arrays keep order. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function hashMessage(message) {
  return sha256(stableStringify(message))
}

/** Extract `/models/{model}:generateContent` (tolerates an optional /v1beta prefix). */
export function parseTargetPath(rawUrl) {
  const url = new URL(rawUrl || '/', 'http://127.0.0.1')
  const match = /^(?:\/v1beta)?\/models\/(.+?):(streamGenerateContent|generateContent)$/.exec(url.pathname)
  return {
    target: Boolean(match),
    model: match ? match[1] : null,
    kind: match ? match[2] : null,
    pathname: url.pathname,
    search: url.search,
  }
}

export function bareModelId(model) {
  return String(model || '').replace(/^models\//, '')
}

function lastModelIndex(contents) {
  for (let i = contents.length - 1; i >= 0; i--) {
    const role = contents[i] && contents[i].role
    if (role === 'model' || role === 'assistant') return i
  }
  return contents.length - 1
}

function sumTokens(messages) {
  let total = 0
  for (const message of messages) total += estimateTokens(stableStringify(message))
  return total
}

/** Build the payload-side plan for a new cache without consulting records. */
export function buildCreatePlan(modelId, body) {
  const contents = Array.isArray(body && body.contents) ? body.contents : []
  if (!contents.length) return null
  const splitIndex = lastModelIndex(contents)
  const cacheContents = contents.slice(0, splitIndex + 1)
  if (!cacheContents.length) return null
  const systemHash = body.systemInstruction ? sha256(stableStringify(body.systemInstruction)) : ''
  const toolsHash = body.tools ? sha256(stableStringify(body.tools)) : ''
  const toolConfigHash = body.toolConfig ? sha256(stableStringify(body.toolConfig)) : ''
  const chain = cacheContents.map(hashMessage)
  const prefixTokens =
    estimateTokens(stableStringify(body.systemInstruction || '')) +
    estimateTokens(stableStringify(body.tools || '')) +
    sumTokens(cacheContents)
  return { cacheContents, splitIndex, chain, systemHash, toolsHash, toolConfigHash, prefixTokens }
}

export class CacheManager {
  constructor(config = {}) {
    this.config = mergeConfig(DEFAULT_CONFIG, config)
    this.records = []
    this.rebuildLog = []
    this.backoffUntil = 0
    this.clock = () => Date.now()
    this.stats = {
      requests: 0,
      hits: 0,
      misses: 0,
      skips: 0,
      creates: 0,
      createFailures: 0,
      rebuilds: 0,
    }
  }

  setClock(clock) {
    this.clock = clock
  }

  updateConfig(config) {
    this.config = mergeConfig(this.config, config)
  }

  /** Decide what to do with one generateContent request. Pure: no I/O. */
  plan(modelId, body) {
    const now = this.clock()
    const config = this.config
    this.stats.requests++

    if (!config.enabled) return { action: 'skip', reason: 'DISABLED' }
    if (!Array.isArray(config.models) || !config.models.includes(modelId)) {
      return { action: 'skip', reason: 'MODEL_NOT_ALLOWED' }
    }
    if (/(^|\/)gemini-4/i.test(bareModelId(modelId))) {
      return { action: 'skip', reason: 'GEMINI4_SKIP' }
    }

    const contents = Array.isArray(body && body.contents) ? body.contents : []
    if (!contents.length) return { action: 'skip', reason: 'NO_CONTENT' }

    const systemHash = body.systemInstruction ? sha256(stableStringify(body.systemInstruction)) : ''
    const toolsHash = body.tools ? sha256(stableStringify(body.tools)) : ''
    const toolConfigHash = body.toolConfig ? sha256(stableStringify(body.toolConfig)) : ''
    const chain = contents.map(hashMessage)
    const prefixTokens =
      estimateTokens(stableStringify(body.systemInstruction || '')) +
      estimateTokens(stableStringify(body.tools || '')) +
      sumTokens(contents)

    const record = this.findCompatible(modelId, chain, systemHash, toolsHash, toolConfigHash, now)
    if (record) {
      const tailStart = record.chain.length
      const tail = contents.slice(tailStart)
      if (!tail.length) {
        // A byte-identical repeat would need an empty `contents` array, which
        // Gemini rejects; re-sending the last message duplicates it. Bypass.
        return { action: 'skip', reason: 'NO_TAIL', prefixTokens }
      }
      const tailTokens = sumTokens(tail)
      const remaining = record.expiresAt - now
      let rebuild = false
      let rebuildReason = ''
      if (tailTokens >= config.tailTokens) {
        rebuild = true
        rebuildReason = 'TAIL'
      } else if (remaining <= config.refreshBeforeSeconds * 1000) {
        rebuild = true
        rebuildReason = 'REFRESH'
      }
      record.lastUsedAt = now
      record.hits++
      this.stats.hits++
      return { action: 'hit', record, tailStart, tail, tailTokens, rebuild, rebuildReason, chain, prefixTokens }
    }

    this.stats.misses++
    const createPlan = buildCreatePlan(modelId, body)
    if (!createPlan) return { action: 'skip', reason: 'NO_CACHEABLE_CONTENT' }
    // Gate on what will actually be cached: the trailing user turn is not part
    // of the cached prefix, so counting it would pass the gate and still hit the
    // upstream's minimum-token rejection.
    if (createPlan.prefixTokens < config.minPrefixTokens) {
      return { action: 'skip', reason: 'TOO_SMALL', prefixTokens: createPlan.prefixTokens }
    }
    if (now < this.backoffUntil) {
      return { action: 'skip', reason: 'THRASH_BACKOFF', until: this.backoffUntil, prefixTokens: createPlan.prefixTokens }
    }
    return { action: 'create', reason: 'MISS', ...createPlan }
  }

  findCompatible(modelId, chain, systemHash, toolsHash, toolConfigHash, now) {
    const candidates = this.records.filter((record) => {
      if (record.state !== 'active') return false
      if (record.model !== modelId) return false
      if (record.systemHash !== systemHash) return false
      if (record.toolsHash !== toolsHash) return false
      if (record.toolConfigHash !== toolConfigHash) return false
      if (record.expiresAt - now <= this.config.expireSafetyMs) return false
      if (record.chain.length > chain.length) return false
      for (let i = 0; i < record.chain.length; i++) {
        if (record.chain[i] !== chain[i]) return false
      }
      return true
    })
    candidates.sort((a, b) => b.chain.length - a.chain.length || b.lastUsedAt - a.lastUsedAt)
    return candidates[0] || null
  }

  addRecord(record) {
    const now = this.clock()
    const entry = {
      id: record.id || sha256(record.name + ':' + now).slice(0, 12),
      name: record.name,
      model: record.model,
      systemHash: record.systemHash || '',
      toolsHash: record.toolsHash || '',
      toolConfigHash: record.toolConfigHash || '',
      chain: record.chain,
      tokens: record.tokens || 0,
      createdAt: now,
      expiresAt: record.expiresAt,
      lastUsedAt: now,
      hits: 0,
      state: 'active',
    }
    this.records.push(entry)
    if (this.records.length > this.config.maxRecords) {
      this.records.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      while (this.records.length > this.config.maxRecords) this.records.shift()
    }
    this.stats.creates++
    return entry
  }

  invalidate(recordId) {
    const record = this.records.find((item) => item.id === recordId)
    if (record) record.state = 'stale'
    this.records = this.records.filter((item) => item.state === 'active')
  }

  clearRecords() {
    const cleared = this.records.length
    this.records = []
    return cleared
  }

  /** Record a cache creation attempt; returns true when the thrash backoff just engaged. */
  noteRebuild() {
    const now = this.clock()
    this.stats.rebuilds++
    this.rebuildLog.push(now)
    this.rebuildLog = this.rebuildLog.filter((time) => now - time <= this.config.thrashWindowMs)
    if (this.rebuildLog.length >= this.config.thrashMaxRebuilds) {
      this.backoffUntil = now + this.config.thrashBackoffMs
      this.rebuildLog = []
      return true
    }
    return false
  }

  recordHash8(record) {
    return sha256(record.chain.join('|')).slice(0, 8)
  }

  snapshot() {
    return {
      stats: { ...this.stats },
      backoffUntil: this.backoffUntil,
      records: this.records.map((record) => ({
        prefixHash8: this.recordHash8(record),
        model: record.model,
        tokens: record.tokens,
        messages: record.chain.length,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        lastUsedAt: record.lastUsedAt,
        hits: record.hits,
        state: record.state,
      })),
    }
  }
}
