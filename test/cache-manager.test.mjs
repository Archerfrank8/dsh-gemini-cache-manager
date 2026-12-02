import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CacheManager, buildCreatePlan, estimateTokens, stableStringify, parseTargetPath, bareModelId } from '../cache-manager.js'

const MSG = (role, text) => ({ role, parts: [{ text }] })

test('estimateTokens weights ascii and cjk differently', () => {
  assert.equal(estimateTokens('a'.repeat(400)), 100)
  assert.equal(estimateTokens('中'.repeat(100)), 90)
  assert.ok(estimateTokens('中文 mixed text') > estimateTokens('mixed text'))
})

test('stableStringify ignores key order', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }))
})

test('parseTargetPath extracts model with slashes', () => {
  const parsed = parseTargetPath('/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse')
  assert.equal(parsed.target, true)
  assert.equal(parsed.model, 'google/gemini-3.8-flash')
  assert.equal(parsed.kind, 'streamGenerateContent')
  assert.equal(parsed.search, '?alt=sse')
  assert.equal(bareModelId('models/google/gemini-3.8-flash'), 'google/gemini-3.8-flash')
})

test('plan skips small prefixes, unknown models and gemini 4', () => {
  const manager = new CacheManager({ models: ['google/gemini-3.8-flash', 'google/gemini-4-hydrogen'], minPrefixTokens: 50 })
  assert.equal(manager.plan('google/gemini-3.8-flash', { contents: [MSG('user', 'hi')] }).reason, 'TOO_SMALL')
  assert.equal(manager.plan('other-model', { contents: [MSG('user', 'x'.repeat(2000))] }).reason, 'MODEL_NOT_ALLOWED')
  assert.equal(manager.plan('google/gemini-4-hydrogen', { contents: [MSG('user', 'x'.repeat(2000))] }).reason, 'GEMINI4_SKIP')
})

test('plan creates a cache ending at the last model message', () => {
  const manager = new CacheManager({ minPrefixTokens: 10 })
  const body = {
    systemInstruction: { parts: [{ text: 'sys' }] },
    tools: [{ functionDeclarations: [{ name: 't' }] }],
    contents: [MSG('user', 'q1'), MSG('model', 'a1'), MSG('user', 'q2'), MSG('model', 'a2'), MSG('user', 'q3')],
  }
  const decision = manager.plan('google/gemini-3.8-flash', body)
  assert.equal(decision.action, 'create')
  assert.equal(decision.cacheContents.length, 4)
  assert.equal(decision.cacheContents.at(-1).role, 'model')
  assert.equal(decision.chain.length, 4)
})

test('hit returns only the tail and flags rebuild by tail size', () => {
  const manager = new CacheManager({ minPrefixTokens: 10, tailTokens: 100 })
  const body = { contents: [MSG('user', 'q1'), MSG('model', 'a1'), MSG('user', 'q2'), MSG('model', 'a2')] }
  const create = manager.plan('google/gemini-3.8-flash', body)
  manager.addRecord({
    name: 'cachedContents/1',
    model: 'google/gemini-3.8-flash',
    systemHash: create.systemHash,
    toolsHash: create.toolsHash,
    toolConfigHash: create.toolConfigHash,
    chain: create.chain,
    tokens: 900,
    expiresAt: Date.now() + 600000,
  })
  const extended = { contents: [...body.contents, MSG('user', 'q3'), MSG('model', 'a3')] }
  const hit = manager.plan('google/gemini-3.8-flash', extended)
  assert.equal(hit.action, 'hit')
  assert.equal(hit.tail.length, 2)
  assert.equal(hit.rebuild, false)

  const bigTail = { contents: [...body.contents, MSG('user', 'q'.repeat(600)), MSG('model', 'a'.repeat(600))] }
  const rebuild = manager.plan('google/gemini-3.8-flash', bigTail)
  assert.equal(rebuild.action, 'hit')
  assert.equal(rebuild.rebuild, true)
  assert.equal(rebuild.rebuildReason, 'TAIL')
})

test('buildCreatePlan drops the trailing user message', () => {
  const plan = buildCreatePlan('google/gemini-3.8-flash', {
    contents: [MSG('user', 'q1'), MSG('model', 'a1'), MSG('user', 'q2')],
  })
  assert.equal(plan.cacheContents.length, 2)
  assert.equal(plan.cacheContents.at(-1).role, 'model')
})

test('byte-identical retry bypasses the cache instead of duplicating a message', () => {
  const manager = new CacheManager({ minPrefixTokens: 10 })
  const body = { contents: [MSG('user', 'q1'), MSG('model', 'a1'), MSG('user', 'q2'), MSG('model', 'a2')] }
  const create = manager.plan('google/gemini-3.8-flash', body)
  manager.addRecord({
    name: 'cachedContents/retry',
    model: 'google/gemini-3.8-flash',
    systemHash: create.systemHash,
    toolsHash: create.toolsHash,
    toolConfigHash: create.toolConfigHash,
    chain: create.chain,
    tokens: 900,
    expiresAt: Date.now() + 600000,
  })
  const retry = manager.plan('google/gemini-3.8-flash', body)
  assert.equal(retry.action, 'skip')
  assert.equal(retry.reason, 'NO_TAIL')
})

test('create gate counts only the cacheable prefix, not the trailing user turn', () => {
  const manager = new CacheManager({ minPrefixTokens: 100 })
  const body = { contents: [MSG('user', 'q1'), MSG('model', 'a1'), MSG('user', 'x'.repeat(2000))] }
  const decision = manager.plan('google/gemini-3.8-flash', body)
  assert.equal(decision.action, 'skip')
  assert.equal(decision.reason, 'TOO_SMALL')
  assert.ok(decision.prefixTokens < 100)
})

test('thrash guard engages after three rebuilds in the window', () => {
  const manager = new CacheManager({ minPrefixTokens: 10, thrashMaxRebuilds: 3, thrashWindowMs: 60000, thrashBackoffMs: 60000 })
  assert.equal(manager.noteRebuild(), false)
  assert.equal(manager.noteRebuild(), false)
  assert.equal(manager.noteRebuild(), true)
  const decision = manager.plan('google/gemini-3.8-flash', { contents: [MSG('user', 'x'.repeat(400)), MSG('model', 'y')] })
  assert.equal(decision.reason, 'THRASH_BACKOFF')
})
