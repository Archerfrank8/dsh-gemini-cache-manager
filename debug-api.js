import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const STATE_FILE = 'state.json'
const ERROR_FILE = 'errors.jsonl'
const LAST_ERROR_FILE = 'LAST_ERROR.txt'
const TRACE_FILE = 'trace.jsonl'
const RUNS_DIR = 'runs'
const MAX_ERROR_BYTES = 5 * 1024 * 1024
const MAX_ERROR_FILES = 3
const MAX_RUN_FILES = 20

export function redact(text) {
  return String(text == null ? '' : text)
    .replace(/([?&]key=)[^&\s"']*/gi, '$1***')
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1***')
}

function hostIsLoopback(hostHeader) {
  if (!hostHeader) return false
  const host = String(hostHeader).replace(/^\[/, '').replace(/\](:\d+)?$/, '')
  const name = host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

function socketIsLoopback(address) {
  if (!address) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

export class Store {
  constructor(config, clock = () => Date.now()) {
    this.config = config
    this.clock = clock
    this.dir = config.logDir
    this.bootId = new Date(this.clock()).toISOString().replace(/[:.]/g, '-')
    this.startedAt = this.clock()
    this.state = null
    this.stateTimer = null
    this.lastError = null
    this.listeners = new Set()
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.mkdirSync(path.join(this.dir, RUNS_DIR), { recursive: true })
    } catch {
      /* logging must never break the proxy */
    }
    this.archivePreviousRun()
  }

  onError(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  archivePreviousRun() {
    try {
      const file = path.join(this.dir, STATE_FILE)
      if (!fs.existsSync(file)) return
      const runs = path.join(this.dir, RUNS_DIR)
      const target = path.join(runs, `run-${this.bootId}.json`)
      fs.copyFileSync(file, target)
      fs.rmSync(file, { force: true })
      const files = fs.readdirSync(runs).filter((name) => name.endsWith('.json')).sort()
      while (files.length > MAX_RUN_FILES) fs.rmSync(path.join(runs, files.shift()), { force: true })
    } catch {
      /* ignore */
    }
  }

  sanitizeConfig() {
    const config = { ...this.config }
    delete config.apiKey
    return config
  }

  logError(code, message, context = {}) {
    const record = {
      ts: new Date(this.clock()).toISOString(),
      code,
      message: redact(message).slice(0, 500),
      context: {
        path: context.path ? redact(String(context.path).split('?')[0]) : undefined,
        model: context.model,
        status: context.status,
        tailTokens: context.tailTokens,
        hash8: context.hash8,
        reason: context.reason ? redact(String(context.reason)).slice(0, 160) : undefined,
      },
    }
    this.lastError = record
    try {
      const file = path.join(this.dir, ERROR_FILE)
      this.rotateIfNeeded(file, ERROR_FILE)
      fs.appendFileSync(file, JSON.stringify(record) + '\n')
      fs.writeFileSync(
        path.join(this.dir, LAST_ERROR_FILE),
        `[${record.ts}] ${record.code}\n${record.message}\n${JSON.stringify(record.context)}\n`,
      )
    } catch {
      /* ignore */
    }
    for (const listener of this.listeners) {
      try {
        listener(record)
      } catch {
        /* ignore listener failures */
      }
    }
    return record
  }

  rotateIfNeeded(file, baseName) {
    try {
      if (!fs.existsSync(file)) return
      if (fs.statSync(file).size < MAX_ERROR_BYTES) return
      for (let i = MAX_ERROR_FILES - 1; i >= 1; i--) {
        const from = path.join(this.dir, `${baseName}.${i}`)
        const to = path.join(this.dir, `${baseName}.${i + 1}`)
        if (fs.existsSync(from)) fs.renameSync(from, to)
      }
      fs.renameSync(file, path.join(this.dir, `${baseName}.1`))
    } catch {
      /* ignore */
    }
  }

  trace(phase, detail = {}) {
    if (!this.config.debugTrace) return
    try {
      const line = { ts: new Date(this.clock()).toISOString(), phase, ...detail }
      fs.appendFileSync(path.join(this.dir, TRACE_FILE), JSON.stringify(line) + '\n')
    } catch {
      /* ignore */
    }
  }

  /** Persist a status snapshot, debounced. */
  saveState(snapshot) {
    this.state = { ...snapshot, schemaVersion: 1, bootId: this.bootId, startedAt: this.startedAt, updatedAt: this.clock() }
    if (this.stateTimer) return
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null
      this.flushState()
    }, 2000)
    if (this.stateTimer.unref) this.stateTimer.unref()
  }

  flushState() {
    if (!this.state) return
    try {
      const file = path.join(this.dir, STATE_FILE)
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ ...this.state, config: this.sanitizeConfig() }, null, 2))
      fs.renameSync(tmp, file)
    } catch {
      /* ignore */
    }
  }

  readErrors(limit = 50) {
    try {
      const file = path.join(this.dir, ERROR_FILE)
      if (!fs.existsSync(file)) return []
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      return lines.slice(-Math.max(1, Math.min(500, limit))).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { raw: line }
        }
      })
    } catch {
      return []
    }
  }

  close() {
    if (this.stateTimer) clearTimeout(this.stateTimer)
    this.stateTimer = null
    this.flushState()
  }
}

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i

function originAllowed(origin) {
  return Boolean(origin) && LOOPBACK_ORIGIN.test(String(origin))
}

function corsHeaders(origin) {
  if (!originAllowed(origin)) return {}
  return {
    'access-control-allow-origin': String(origin),
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,x-gemini-cache',
    'access-control-max-age': '600',
    vary: 'Origin',
  }
}

function readJsonBody(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        request.destroy()
        reject(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

const UI_HTML = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>Gemini 缓存代理</title>
<style>
body{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:24px;background:#0f1115;color:#e8e8e8;max-width:920px}
.card{border:1px solid #2a2d34;border-radius:10px;padding:14px 16px;margin:0 0 14px;display:flex;flex-direction:column;gap:10px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.muted{color:#9aa0a6;font-size:12px}
.ok{color:#34d399;font-size:13px}
.err{color:#f87171;font-size:13px;white-space:pre-wrap}
.item{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:8px;background:#171a20}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}
button{padding:6px 12px;border-radius:8px;border:1px solid #3a3f47;background:#232830;color:inherit;cursor:pointer;font-size:13px}
button.primary{background:#3b82f6;border-color:#3b82f6;color:#fff}
button:disabled{opacity:.5;cursor:not-allowed}
@media (prefers-color-scheme:light){body{background:#fafafa;color:#1f2328}.card{border-color:#e1e4e8}.item{background:#f2f4f6}.muted{color:#6b7280}button{background:#f0f2f4;border-color:#d0d7de;color:#1f2328}button.primary{background:#3b82f6;border-color:#3b82f6;color:#fff}}
.bar{height:4px;border-radius:2px;background:#2a2d34;overflow:hidden}
.fill{height:100%;width:100%;background:#3b82f6;transition:width .4s linear}
@media (prefers-color-scheme:light){.bar{background:#e5e7eb}}
</style></head><body>
<h2 style="margin:0 0 6px">Gemini 缓存代理</h2>
<div id="status" class="muted">加载中…</div>
<div class="card">
  <div class="row"><b>抓取与选择</b><span class="muted" style="margin-left:auto">原路由不会被修改</span></div>
  <div id="sources" class="muted">加载中…</div>
  <div class="row">
    <button id="refresh">刷新</button>
    <button id="apply" class="primary">启用所选</button>
    <button id="remove">移除代理路由</button>
    <button id="clear">清空本地记录</button>
  </div>
  <div id="msg"></div>
</div>
<div class="card"><div class="row"><b>已生效的代理路由</b></div><div id="proxies" class="muted">加载中…</div></div>
<div class="card">
  <div class="row"><b>缓存剩余时间</b><span class="muted" id="ttlHint" style="margin-left:auto"></span></div>
  <div id="records" class="muted">加载中…</div>
</div>
<div class="muted">模型选择器里选带 (本地缓存) 的模型即启用缓存；选原模型即绕过。关掉本页不影响使用。</div>
<script>
var selected = {};
var lastStatus = null;
function $(id){return document.getElementById(id)}
function text(tag, cls, value){var e=document.createElement(tag); if(cls) e.className=cls; e.textContent=value; return e}
function api(path, opts){
  var headers = {};
  if (opts && opts.body) headers['content-type']='application/json';
  if (opts && opts.method && opts.method !== 'GET') headers['x-gemini-cache']='1';
  return fetch('/__gemini-cache' + path, { method:(opts&&opts.method)||'GET', headers:headers, body:opts&&opts.body })
    .then(function(r){ return r.json().then(function(d){ if(!r.ok) throw new Error(d.error||('HTTP '+r.status)); return d }) });
}
function setMsg(kind, value){ var m=$('msg'); m.className = kind==='err'?'err':'ok'; m.textContent = value||'' }
function load(){
  setMsg('', '')
  var statusReq = api('/manage/status').then(function(s){
    lastStatus = s;
    renderRecords();
    $('status').textContent = '运行中 · 端口 ' + s.config.port + ' · 请求 ' + (s.stats.requests||0) + ' · 命中 ' + (s.stats.hits||0) + ' · 重建 ' + (s.stats.rebuilds||0) + ' · 记录 ' + (s.records||[]).length;
    return s.available ? api('/manage/scan') : null;
  }).then(function(scan){
    if (!scan) { $('sources').textContent = '管理功能不可用：需要宿主配置编辑器。'; return }
    var box=$('sources'); box.textContent=''; box.className='';
    var list=(scan.sources||[]);
    if(!list.length){ box.appendChild(text('div','muted','未发现可镜像的 Gemini 3 路由。请先在 设置 → 模型 里配置服务商。')) }
    list.forEach(function(src){
      var label=document.createElement('label'); label.className='item';
      var cb=document.createElement('input'); cb.type='checkbox'; cb.disabled=!!src.mirrored; cb.checked=!!selected[src.name];
      cb.onchange=function(){ selected[src.name]=cb.checked };
      var info=document.createElement('span');
      info.appendChild(text('div','',src.name + (src.mirrored?'（已镜像）':'')));
      info.appendChild(text('div','muted mono',src.baseURL));
      info.appendChild(text('div','muted mono',(src.models||[]).join(', ')));
      label.appendChild(cb); label.appendChild(info); box.appendChild(label);
    });
    var pbox=$('proxies'); pbox.textContent=''; pbox.className='';
    var proxies=(scan.proxies||[]);
    if(!proxies.length){ pbox.appendChild(text('div','muted','还没有代理路由。勾选上面的路由并点「启用所选」。')) }
    proxies.forEach(function(p){
      var item=document.createElement('div'); item.className='item';
      var info=document.createElement('span');
      info.appendChild(text('div','',p.name));
      info.appendChild(text('div','muted mono','→ ' + (p.upstream||'(默认上游)')));
      info.appendChild(text('div','muted mono',(p.models||[]).join(', ')));
      item.appendChild(info); pbox.appendChild(item);
    });
  }).catch(function(e){ $('status').textContent='连不上代理'; setMsg('err','错误：'+e.message) });
}
function formatMs(ms){
  if (ms <= 0) return '已过期';
  var total = Math.floor(ms / 1000);
  var m = Math.floor(total / 60);
  var s = total % 60;
  return (m < 10 ? '0' + m : m) + ':' + (s < 10 ? '0' + s : s);
}
function renderRecords(){
  var box = $('records');
  if (!box) return;
  if (!lastStatus) { box.textContent = '加载中…'; return }
  var records = lastStatus.records || [];
  var cfg = lastStatus.config || {};
  var ttl = (cfg.ttlSeconds || 2100) * 1000;
  var refresh = (cfg.refreshBeforeSeconds || 300) * 1000;
  var hint = $('ttlHint');
  if (hint) hint.textContent = 'TTL ' + formatMs(ttl) + ' · 续建阈值 ' + formatMs(refresh);
  box.textContent = '';
  box.className = '';
  if (!records.length) {
    box.appendChild(text('div','muted','还没有缓存记录。大前缀命中后这里会出现倒计时。'));
    return;
  }
  records.forEach(function(r){
    var row = document.createElement('div');
    row.className = 'item';
    row.style.flexDirection = 'column';
    row.style.gap = '4px';
    var top = document.createElement('div');
    top.className = 'row';
    var left = document.createElement('span');
    left.style.flex = '1';
    left.appendChild(text('div','',(r.model||'') + ' · ' + (r.messages||0) + ' 条 · ' + (r.tokens||0) + ' tokens'));
    left.appendChild(text('div','muted mono','#' + (r.prefixHash8||'') + ' · 命中 ' + (r.hits||0)));
    var ttlEl = document.createElement('span');
    ttlEl.className = 'mono';
    ttlEl.setAttribute('data-expires', String(r.expiresAt||0));
    ttlEl.setAttribute('data-refresh', String(refresh));
    ttlEl.textContent = formatMs((r.expiresAt||0) - Date.now());
    top.appendChild(left);
    top.appendChild(ttlEl);
    var bar = document.createElement('div');
    bar.className = 'bar';
    var fill = document.createElement('div');
    fill.className = 'fill';
    fill.setAttribute('data-expires', String(r.expiresAt||0));
    fill.setAttribute('data-refresh', String(refresh));
    fill.setAttribute('data-ttl', String(ttl));
    bar.appendChild(fill);
    row.appendChild(top);
    row.appendChild(bar);
    box.appendChild(row);
  });
  renderCountdowns();
}
function renderCountdowns(){
  var els = document.querySelectorAll('[data-expires]');
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    var remaining = Number(el.getAttribute('data-expires')) - Date.now();
    var refresh = Number(el.getAttribute('data-refresh') || 0);
    if (el.className === 'fill') {
      var ttl = Number(el.getAttribute('data-ttl') || 0);
      var pct = ttl > 0 ? Math.max(0, Math.min(100, remaining / ttl * 100)) : 0;
      el.style.width = pct.toFixed(1) + '%';
      el.style.background = remaining <= 0 ? '#f87171' : (remaining <= refresh ? '#fbbf24' : '#3b82f6');
    } else {
      el.textContent = formatMs(remaining);
      el.style.color = remaining <= 0 ? '#f87171' : (remaining <= refresh ? '#fbbf24' : '');
    }
  }
}
function act(label, fn){
  setMsg('', '')
  return fn().then(function(r){ setMsg('ok', r.message || '已完成'); load() }).catch(function(e){ setMsg('err','错误：'+e.message) })
}
$('refresh').onclick=load;
$('apply').onclick=function(){
  var names=Object.keys(selected).filter(function(n){return selected[n]});
  if(!names.length){ setMsg('err','先勾选要镜像的路由'); return }
  act('', function(){ return api('/manage/apply',{method:'POST',body:JSON.stringify({names:names})}).then(function(r){ return {message:'已新增 '+r.added+' 条代理路由；刷新或重启窗口后模型选择器会出现带 (本地缓存) 的模型'} }) })
};
$('remove').onclick=function(){ act('', function(){ return api('/manage/remove',{method:'POST',body:'{}'}).then(function(r){ return {message:'已移除 '+r.removed+' 条代理路由'} }) }) };
$('clear').onclick=function(){ act('', function(){ return api('/manage/clear-records',{method:'POST',body:'{}'}).then(function(r){ return {message:'已清空本地 '+r.cleared+' 条记录（远端缓存仍按 TTL 过期）'} }) }) };
load();
setInterval(renderCountdowns, 1000);
setInterval(function(){ if (!document.hidden) load() }, 15000);
</script></body></html>`

export function createDebugHandler({ store, manager, config, actions }) {
  return async function handleDebug(req, res) {
    if (!req.url || !req.url.startsWith('/__gemini-cache/')) return false
    const origin = req.headers.origin
    const cors = corsHeaders(origin)
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors })
      res.end(JSON.stringify(payload, null, 2))
    }

    if (!socketIsLoopback(req.socket && req.socket.remoteAddress)) {
      send(403, { error: 'forbidden' })
      return true
    }
    if (!hostIsLoopback(req.headers.host)) {
      send(403, { error: 'forbidden host' })
      return true
    }
    if (req.method === 'OPTIONS') {
      if (!originAllowed(origin)) {
        send(403, { error: 'origin not allowed' })
        return true
      }
      res.writeHead(204, cors)
      res.end()
      return true
    }

    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname

    if (pathname === '/__gemini-cache/ui') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
      })
      res.end(UI_HTML)
      return true
    }

    if (pathname.startsWith('/__gemini-cache/manage/')) {
      const op = pathname.slice('/__gemini-cache/manage/'.length)
      if (op === 'status') {
        const available = Boolean(actions) && (typeof actions.available !== 'function' || Boolean(actions.available()))
        send(200, {
          schemaVersion: 1,
          available,
          config: store.sanitizeConfig(),
          ...manager.snapshot(),
          lastError: store.lastError,
        })
        return true
      }
      if (req.method === 'POST' && req.headers['x-gemini-cache'] !== '1') {
        send(403, { error: 'missing x-gemini-cache header' })
        return true
      }
      if (!actions) {
        send(501, { error: 'management is only available inside DSH (config editor missing)' })
        return true
      }
      try {
        if (op === 'scan' && req.method === 'GET') {
          send(200, await actions.scan())
          return true
        }
        if (op === 'apply' && req.method === 'POST') {
          const body = await readJsonBody(req)
          send(200, await actions.apply(Array.isArray(body.names) ? body.names : []))
          return true
        }
        if (op === 'remove' && req.method === 'POST') {
          send(200, await actions.remove())
          return true
        }
        if (op === 'clear-records' && req.method === 'POST') {
          const cleared = manager.clearRecords()
          send(200, { cleared })
          return true
        }
        send(404, { error: 'unknown management endpoint' })
      } catch (error) {
        send(500, { error: String((error && error.message) || error) })
      }
      return true
    }

    if (pathname === '/__gemini-cache/status') {
      send(200, {
        schemaVersion: 1,
        bootId: store.bootId,
        startedAt: store.startedAt,
        config: store.sanitizeConfig(),
        ...manager.snapshot(),
        lastError: store.lastError,
      })
      return true
    }
    if (pathname === '/__gemini-cache/records') {
      send(200, { schemaVersion: 1, records: manager.snapshot().records })
      return true
    }
    if (pathname === '/__gemini-cache/errors') {
      const limit = Number(url.searchParams.get('limit') || 50)
      send(200, { schemaVersion: 1, errors: store.readErrors(limit) })
      return true
    }
    if (pathname === '/__gemini-cache/config') {
      send(200, { schemaVersion: 1, config: store.sanitizeConfig() })
      return true
    }
    send(404, { error: 'unknown endpoint' })
    return true
  }
}

export function newBootId() {
  return createHash('sha256').update(String(Date.now()) + Math.random()).digest('hex').slice(0, 12)
}
