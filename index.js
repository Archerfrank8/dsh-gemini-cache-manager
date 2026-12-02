import { startProxy } from './proxy-server.js'

export const name = 'gemini-cache-manager'

/**
 * Host-side management actions for the settings panel. Everything resolves the
 * config editor lazily, so the service may mount after this plugin.
 */
export function createHostActions(ctx, config) {
  const port = Number(config.port) || 18787

  function resolveEditor() {
    try {
      const get = typeof ctx.get === 'function' ? (key) => ctx.get(key) : () => undefined
      const editor = get('configEditor')
      return editor && typeof editor.configuration === 'function' && typeof editor.edit === 'function' ? editor : null
    } catch {
      return null
    }
  }

  function nameOf(entry) {
    const values = []
    for (const read of [
      () => entry.name,
      () => entry.id,
      () => entry.options && entry.options.name,
      () => entry.patchId,
    ]) {
      try {
        values.push(read())
      } catch {
        /* guarded getter */
      }
    }
    return values.filter((value) => typeof value === 'string').join(' ')
  }

  function locate(editor) {
    const list = editor.configuration()
    const item = list.find(({ entry }) => nameOf(entry).includes('dsh-llm-pi-ai'))
    if (!item) throw new Error('找不到 llm-pi-ai 配置条目')
    return item
  }

  function providersOf(item) {
    if (item && item.override && item.override.providers) return item.override.providers
    return (item && item.inherited && item.inherited.providers) || {}
  }

  const isProxy = (provider) => Boolean(provider && provider.headers && provider.headers['x-gemini-upstream'])
  const gemini3 = (provider) =>
    (provider && Array.isArray(provider.models) ? provider.models : []).filter((model) => /gemini-3/i.test(String(model && model.id)))

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /**
   * The proxy server and its sockets are created during plugin startup, which may
   * itself run inside an HMR transaction. AsyncLocalStorage propagates that marker
   * to the long-lived server, so a later config edit would look "nested". Exit the
   * inherited store before calling the config editor.
   */
  function outsideHmr(operation) {
    try {
      const hmr = typeof ctx.get === 'function' ? ctx.get('hmr') : undefined
      const als = hmr && hmr.executing
      if (als && typeof als.exit === 'function') return als.exit(operation)
    } catch {
      /* fall through */
    }
    return operation()
  }

  let queue = Promise.resolve()
  function editOnce(editor, entry, change) {
    const run = () => outsideHmr(() => editor.edit(entry, change))
    const task = queue.then(run, run)
    queue = task.catch(() => {})
    return task
  }

  async function editConfig(editor, entry, change) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await editOnce(editor, entry, change)
      } catch (error) {
        const message = String((error && error.message) || error)
        if (!/cannot be nested/i.test(message) || attempt >= 7) throw error
        await sleep(400 * (attempt + 1))
      }
    }
  }

  return {
    available: () => Boolean(resolveEditor()),

    async scan() {
      const editor = resolveEditor()
      if (!editor) throw new Error('配置编辑器不可用（非 DSH 宿主环境）')
      const item = locate(editor)
      const providers = providersOf(item)
      const sources = []
      const proxies = []
      for (const [name, provider] of Object.entries(providers)) {
        if (!provider || provider.api !== 'google-generative-ai') continue
        const models = gemini3(provider)
        if (isProxy(provider)) {
          proxies.push({
            name,
            upstream: String(provider.headers['x-gemini-upstream'] || ''),
            models: (provider.models || []).map((model) => model.id),
          })
        } else if (models.length) {
          sources.push({
            name,
            baseURL: String(provider.baseURL || ''),
            models: models.map((model) => model.id),
            mirrored: Boolean(providers[name + '-proxy']),
          })
        }
      }
      return { schemaVersion: 1, port, sources, proxies }
    },

    async apply(names) {
      const editor = resolveEditor()
      if (!editor) throw new Error('配置编辑器不可用（非 DSH 宿主环境）')
      const item = locate(editor)
      const requested = Array.isArray(names) ? names : []
      let added = 0
      await editConfig(editor, item.entry, (current) => {
        const providers = { ...((current && current.providers) || {}) }
        for (const name of requested) {
          const source = providers[name]
          if (!source || source.api !== 'google-generative-ai') continue
          const models = gemini3(source)
          if (!models.length) continue
          const proxyName = name + '-proxy'
          if (providers[proxyName]) continue
          providers[proxyName] = {
            displayName: proxyName,
            ...(source.apiKeyEnv ? { apiKeyEnv: source.apiKeyEnv } : {}),
            ...(source.apiKey ? { apiKey: source.apiKey } : {}),
            api: 'google-generative-ai',
            baseURL: 'http://127.0.0.1:' + port,
            headers: { 'x-gemini-upstream': String(source.baseURL || '').replace(/\/$/, '') },
            models: models.map((model) => ({ ...model, name: (model.name || model.id) + ' (本地缓存)' })),
          }
          added++
        }
        return { ...current, providers }
      })
      return { schemaVersion: 1, added }
    },

    async remove() {
      const editor = resolveEditor()
      if (!editor) throw new Error('配置编辑器不可用（非 DSH 宿主环境）')
      const item = locate(editor)
      let removed = 0
      await editConfig(editor, item.entry, (current) => {
        const providers = { ...((current && current.providers) || {}) }
        for (const [name, provider] of Object.entries(providers)) {
          if (/-proxy$/.test(name) && isProxy(provider)) {
            delete providers[name]
            removed++
          }
        }
        return { ...current, providers }
      })
      return { schemaVersion: 1, removed }
    },
  }
}

export function apply(ctx, config) {
  let handle = null
  let logger = console
  try {
    if (ctx && typeof ctx.logger === 'function') logger = ctx.logger('gemini-cache')
  } catch {
    logger = console
  }
  const info = (message) => {
    try {
      if (typeof logger.info === 'function') logger.info(message)
    } catch {
      /* ignore */
    }
  }
  const error = (message) => {
    try {
      if (typeof logger.error === 'function') logger.error(message)
    } catch {
      /* ignore */
    }
  }

  const actions = createHostActions(ctx, config || {})

  ctx.effect(() => {
    try {
      handle = startProxy(config || {}, { actions })
      handle.listening.then((ok) => {
        if (ok) info(`[gemini-cache] listening on ${handle.config.host}:${handle.config.port}`)
        else error('[gemini-cache] failed to listen; see errors.jsonl in the log directory')
      })
      handle.store.onError((record) => error(`[gemini-cache] ${record.code}: ${record.message}`))
    } catch (failure) {
      handle = null
      error('[gemini-cache] failed to start: ' + (failure && failure.message))
    }
    return () => {
      try {
        if (handle) handle.close()
      } catch {
        /* ignore */
      }
      handle = null
    }
  })
}
