import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Store, redact } from '../debug-api.js'
import { tempDir, cleanup } from './helpers.mjs'

test('redact hides query keys and api-key headers', () => {
  assert.equal(redact('https://x/?key=SECRET&a=1'), 'https://x/?key=***&a=1')
  assert.equal(redact('x-goog-api-key: SECRET'), 'x-goog-api-key: ***')
})

test('logError redacts the reason text before storing it', () => {
  const dir = tempDir('debug-api-')
  try {
    const store = new Store({ logDir: dir }, () => Date.now())
    store.logError('CACHE_CREATE_FAILED', 'create failed', { reason: 'GET https://x/?key=SECRET_TOKEN&a=1' })
    const content = fs.readFileSync(path.join(dir, 'errors.jsonl'), 'utf8')
    assert.ok(!content.includes('SECRET_TOKEN'))
    assert.ok(content.includes('key=***'))
  } finally {
    cleanup(dir)
  }
})
