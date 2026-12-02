import http from 'node:http'

export async function startMockUpstream() {
  const state = {
    created: [],
    requests: [],
    validCaches: new Set(),
    failCreate: false,
    failFirst: 0,
    forceStatus: null,
    tokens: 8000,
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      let body = null
      try {
        body = raw.length ? JSON.parse(raw.toString('utf8')) : null
      } catch {
        body = null
      }
      state.requests.push({ url: req.url, method: req.method, headers: req.headers, body, raw })

      if (req.url.includes('/cachedContents')) {
        if (state.failCreate) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 500, message: 'create failed' } }))
          return
        }
        const name = 'projects/p/locations/global/cachedContents/' + (state.created.length + 1)
        state.validCaches.add(name)
        state.created.push({ name, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name,
          expireTime: new Date(Date.now() + 3600 * 1000).toISOString(),
          usageMetadata: { totalTokenCount: state.tokens },
        }))
        return
      }

      if (req.url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"he"}]}}]}\n\n')
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"llo"}]}}],"usageMetadata":{"cachedContentTokenCount":9000}}\n\n')
        res.end()
        return
      }

      if (req.url.includes(':generateContent')) {
        if (state.failFirst > 0) {
          state.failFirst--
          req.socket.destroy()
          return
        }
        if (state.forceStatus) {
          res.writeHead(state.forceStatus, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: state.forceStatus, message: 'forced' } }))
          return
        }
        const cached = body && body.cachedContent
        if (cached && !state.validCaches.has(cached)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 400, message: 'Cached content not found' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          usageMetadata: {
            promptTokenCount: 9000,
            cachedContentTokenCount: cached ? 8500 : 0,
          },
        }))
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  return {
    url: `http://127.0.0.1:${port}/gemini/v1beta`,
    port,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
