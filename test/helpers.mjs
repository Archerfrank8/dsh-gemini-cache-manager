import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function tempDir(prefix = 'gemini-cache-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

const FILLER = 'policy clause about response windows and escalation paths. '

function message(role, text) {
  return { role, parts: [{ text }] }
}

export function makeBody({ pairs = 3, tail = [], system = 'You are a policy assistant.', tools = true, model = 'google/gemini-3.8-flash' } = {}) {
  const contents = []
  for (let i = 0; i < pairs; i++) {
    contents.push(message('user', FILLER.repeat(8) + i))
    contents.push(message('model', FILLER.repeat(8) + 'answer ' + i))
  }
  contents.push(...tail)
  const body = { contents }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  if (tools) {
    body.tools = [{ functionDeclarations: [{ name: 'lookup_policy', description: 'look up a policy', parameters: { type: 'object', properties: { id: { type: 'integer' } } } }] }]
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
  }
  body.generationConfig = { temperature: 0.2 }
  return { body, model }
}

export async function waitFor(predicate, { timeout = 3000, interval = 15 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return false
}
