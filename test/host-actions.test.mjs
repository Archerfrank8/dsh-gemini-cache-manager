import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHostActions } from '../index.js'

function fakeEditor(initial) {
  const store = { providers: initial }
  const entry = { name: '@deepseek-ai/dsh-llm-pi-ai' }
  return {
    configuration: () => [{ entry, inherited: {}, override: { providers: store.providers } }],
    edit: async (_entry, change) => {
      store.providers = change({ providers: store.providers }).providers
    },
    snapshot: () => store,
  }
}

const ctxWith = (editor) => ({ get: (key) => (key === 'configEditor' ? editor : undefined) })

test('scan lists Gemini 3 sources and existing proxies', async () => {
  const editor = fakeEditor({
    'gemini-native': {
      api: 'google-generative-ai',
      baseURL: 'https://gateway.example.com/gemini/v1beta',
      models: [{ id: 'google/gemini-3.8-flash' }, { id: 'google/gemini-4-argon' }],
    },
    'gemini-native-proxy': {
      api: 'google-generative-ai',
      baseURL: 'http://127.0.0.1:18787',
      headers: { 'x-gemini-upstream': 'https://gateway.example.com/gemini/v1beta' },
      models: [{ id: 'google/gemini-3.8-flash' }],
    },
  })
  const actions = createHostActions(ctxWith(editor), { port: 18787 })
  assert.equal(actions.available(), true)
  const scan = await actions.scan()
  assert.equal(scan.sources.length, 1)
  assert.equal(scan.sources[0].name, 'gemini-native')
  assert.deepEqual(scan.sources[0].models, ['google/gemini-3.8-flash'])
  assert.equal(scan.sources[0].mirrored, true)
  assert.equal(scan.proxies.length, 1)
})

test('apply creates a proxy route with the upstream header and model suffix', async () => {
  const editor = fakeEditor({
    'gemini-native': {
      apiKeyEnv: 'GEMINI_API_KEY',
      api: 'google-generative-ai',
      baseURL: 'https://gateway.example.com/gemini/v1beta/',
      models: [{ id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    },
  })
  const actions = createHostActions(ctxWith(editor), { port: 18787 })
  const result = await actions.apply(['gemini-native'])
  assert.equal(result.added, 1)
  const proxy = editor.snapshot().providers['gemini-native-proxy']
  assert.equal(proxy.baseURL, 'http://127.0.0.1:18787')
  assert.equal(proxy.headers['x-gemini-upstream'], 'https://gateway.example.com/gemini/v1beta')
  assert.equal(proxy.models[0].name, 'Gemini 3.8 Flash (本地缓存)')
  assert.equal(proxy.apiKeyEnv, 'GEMINI_API_KEY')
})

test('config edits exit the inherited HMR async context', async () => {
  const editor = fakeEditor({
    'gemini-native': { api: 'google-generative-ai', baseURL: 'https://gateway.example.com/gemini/v1beta', models: [{ id: 'google/gemini-3.8-flash' }] },
  })
  let exited = 0
  const hmr = { executing: { exit: (fn) => { exited += 1; return fn() } } }
  const ctx = { get: (key) => (key === 'configEditor' ? editor : key === 'hmr' ? hmr : undefined) }
  const actions = createHostActions(ctx, { port: 18787 })
  await actions.apply(['gemini-native'])
  assert.equal(exited, 1)
})

test('retries once when the config editor reports a nested HMR transaction', async () => {
  const base = fakeEditor({
    'gemini-native': { api: 'google-generative-ai', baseURL: 'https://gateway.example.com/gemini/v1beta', models: [{ id: 'google/gemini-3.8-flash' }] },
  })
  let attempts = 0
  const editor = {
    ...base,
    edit: async (...args) => {
      attempts += 1
      if (attempts === 1) throw new Error('HMR transactions cannot be nested')
      return base.edit(...args)
    },
  }
  const actions = createHostActions({ get: (key) => (key === 'configEditor' ? editor : undefined) }, { port: 18787 })
  const result = await actions.apply(['gemini-native'])
  assert.equal(result.added, 1)
  assert.equal(attempts, 2)
})

test('apply copies an inline apiKey when the source uses one', async () => {
  const editor = fakeEditor({
    'gemini-native': {
      apiKey: 'sk-inline',
      api: 'google-generative-ai',
      baseURL: 'https://gateway.example.com/gemini/v1beta',
      models: [{ id: 'google/gemini-3.8-flash' }],
    },
  })
  const actions = createHostActions(ctxWith(editor), { port: 18787 })
  await actions.apply(['gemini-native'])
  assert.equal(editor.snapshot().providers['gemini-native-proxy'].apiKey, 'sk-inline')
})

test('remove deletes only generated proxy routes', async () => {
  const editor = fakeEditor({
    'gemini-native': { api: 'google-generative-ai', baseURL: 'https://gateway.example.com/gemini/v1beta', models: [{ id: 'google/gemini-3.8-flash' }] },
    'gemini-proxy': {
      api: 'google-generative-ai',
      baseURL: 'http://127.0.0.1:18787',
      headers: { 'x-gemini-upstream': 'https://gateway.example.com/gemini/v1beta' },
      models: [{ id: 'google/gemini-3.8-flash' }],
    },
    'other-proxy': { api: 'google-generative-ai', baseURL: 'http://127.0.0.1:9999', headers: { 'x-gemini-upstream': 'https://example.com' } },
  })
  const actions = createHostActions(ctxWith(editor), { port: 18787 })
  const result = await actions.remove()
  assert.equal(result.removed, 2)
  assert.deepEqual(Object.keys(editor.snapshot().providers), ['gemini-native'])
})
