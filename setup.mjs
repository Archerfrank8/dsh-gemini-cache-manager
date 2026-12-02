#!/usr/bin/env node
/**
 * One-command setup for dsh-gemini-cache-manager.
 *
 *   node setup.mjs --profile tavern --auto
 *   node setup.mjs --profile tavern --manual
 *   node setup.mjs --profile tavern --dry-run
 *   node setup.mjs --profile tavern --list
 *   node setup.mjs --profile tavern --uninstall
 *
 * It installs the bundle into a profile (dependency + bundle list), then mirrors
 * every allow-listed Gemini provider into a `<name>-proxy` route that points at
 * the local cache proxy and carries its upstream through the `x-gemini-upstream`
 * header. The original route is never touched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PLUGIN_NAME = 'dsh-gemini-cache-manager'
const HEADER = 'x-gemini-upstream'
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

function parseArgs(argv) {
  const args = { port: 18787, mode: null, profile: null, dryRun: false, uninstall: false, yes: false, plugin: PLUGIN_DIR }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile') args.profile = argv[++i]
    else if (arg === '--port') args.port = Number(argv[++i])
    else if (arg === '--auto') args.mode = 'auto'
    else if (arg === '--manual') args.mode = 'manual'
    else if (arg === '--list') args.mode = 'list'
    else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--uninstall') args.uninstall = true
    else if (arg === '--yes') args.yes = true
    else if (arg === '--plugin') args.plugin = path.resolve(argv[++i])
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (!arg.startsWith('--')) args.profile = args.profile || arg
  }
  return args
}

function usage() {
  console.log(`用法: node setup.mjs --profile <name> <mode> [options]

模式:
  --list        只列出发现的可镜像 Gemini 3 路由
  --auto        自动镜像全部
  --manual      交互选择要镜像的路由
  --uninstall   删除本脚本生成的 <name>-proxy 路由

选项:
  --dry-run     只打印将要做的改动
  --port N      本地代理端口（默认 18787）
  --plugin DIR  插件目录（默认脚本所在目录）
  --yes         交互模式跳过确认
`)
}

function fail(message) {
  console.error('✗ ' + message)
  process.exit(1)
}

function loadProfile(name) {
  if (!name) fail('缺少 --profile <name>（例如 tavern 或 desktop）')
  const dir = path.join(DSH_HOME, 'profiles', name)
  if (!fs.existsSync(dir)) fail(`找不到 profile: ${dir}`)
  const pkgPath = path.join(dir, 'package.json')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  if (!fs.existsSync(pkgPath)) fail(`找不到 ${pkgPath}`)
  if (!fs.existsSync(patchPath)) fail(`找不到 ${patchPath}`)
  return { name, dir, pkgPath, patchPath }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function dsh(args, options = {}) {
  const command = process.platform === 'win32' ? ['cmd.exe', ['/c', 'dsh', ...args]] : ['dsh', args]
  return spawnSync(command[0], command[1], { windowsHide: true, ...options })
}

function dumpConfig(profile) {
  const tmp = path.join(os.tmpdir(), `gemini-dump-${Date.now()}.txt`)
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    const result = dsh(['--profile', profile, '--dump-config'], { stdio: ['ignore', fd, fd] })
    fs.closeSync(fd)
    fd = null
    if (result.error || result.status !== 0) return { ok: false, error: result.error || `exit ${result.status}` }
    return { ok: true, text: fs.readFileSync(tmp, 'utf8') }
  } catch (error) {
    return { ok: false, error }
  } finally {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}

/** Minimal, structure-aware YAML reader for the llm-pi-ai providers block. */
function parseProviders(lines) {
  const entryStart = lines.findIndex((line) => /^-\s+(id:\s*llm-pi-ai\b|name:\s*["']?@deepseek-ai\/dsh-llm-pi-ai)/.test(line))
  if (entryStart < 0) return null
  let entryEnd = lines.length
  for (let i = entryStart + 1; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) { entryEnd = i; break }
  }
  const providersLine = lines.findIndex((line, i) => i > entryStart && i < entryEnd && /^ {4}providers:\s*$/.test(line))
  if (providersLine < 0) return null

  const providers = []
  let current = null
  let model = null
  const finishModel = () => { if (model && current) current.models.push(model); model = null }
  const finishProvider = () => { finishModel(); if (current) providers.push(current); current = null }

  for (let i = providersLine + 1; i < entryEnd; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const providerMatch = /^ {6}([A-Za-z0-9_.@-]+):\s*$/.exec(line)
    if (providerMatch) {
      finishProvider()
      current = { name: providerMatch[1], startLine: i, endLine: i, fields: {}, models: [] }
      continue
    }
    if (!current) continue
    current.endLine = i
    if (/^ {8}models:\s*$/.test(line)) continue
    const modelStart = /^ {10}- id:\s*(.+?)\s*$/.exec(line)
    if (modelStart) {
      finishModel()
      model = { id: modelStart[1].replace(/^["']|["']$/g, ''), startLine: i, endLine: i, lines: [line], name: null }
      continue
    }
    if (model) {
      model.endLine = i
      model.lines.push(line)
      const nameMatch = /^ {12}name:\s*(.+?)\s*$/.exec(line)
      if (nameMatch) model.name = nameMatch[1].replace(/^["']|["']$/g, '')
      continue
    }
    const fieldMatch = /^ {8}([A-Za-z0-9_]+):\s*(.*?)\s*$/.exec(line)
    if (fieldMatch) current.fields[fieldMatch[1]] = fieldMatch[2].replace(/^["']|["']$/g, '')
  }
  finishProvider()
  return { entryStart, entryEnd, providers }
}

function discover(providers, port) {
  return providers
    .filter((provider) => provider.fields.api === 'google-generative-ai')
    .filter((provider) => provider.fields.baseURL && !/127\.0\.0\.1|localhost/.test(provider.fields.baseURL))
    .filter((provider) => provider.models.some((model) => /gemini-3/i.test(model.id)))
    .map((provider) => {
      const models = provider.models.filter((model) => /gemini-3/i.test(model.id))
      return {
        source: provider,
        proxyName: `${provider.name}-proxy`,
        upstream: provider.fields.baseURL.replace(/\/$/, ''),
        models,
        port,
      }
    })
}

function buildProxyBlock(candidate) {
  const source = candidate.source
  const lines = []
  lines.push(`      ${candidate.proxyName}:`)
  lines.push(`        displayName: ${candidate.proxyName}`)
  if (source.fields.apiKeyEnv) lines.push(`        apiKeyEnv: ${source.fields.apiKeyEnv}`)
  lines.push('        api: google-generative-ai')
  lines.push(`        baseURL: http://127.0.0.1:${candidate.port}`)
  lines.push('        headers:')
  lines.push(`          ${HEADER}: ${candidate.upstream}`)
  lines.push('        models:')
  for (const model of candidate.models) {
    const renamed = model.name ? `${model.name} (本地缓存)` : (model.id.startsWith('google/') ? model.id.slice(7) : model.id) + ' (本地缓存)'
    for (const raw of model.lines) {
      if (/^ {12}name:/.test(raw)) lines.push(`            name: ${JSON.stringify(renamed)}`)
      else lines.push(raw)
    }
    if (!model.name) {
      const idIndex = lines.length - model.lines.length
      lines.splice(idIndex + 1, 0, `            name: ${JSON.stringify(renamed)}`)
    }
  }
  return lines
}

function insertBlocks(lines, insertions) {
  const sorted = [...insertions].sort((a, b) => b.afterLine - a.afterLine)
  for (const insertion of sorted) lines.splice(insertion.afterLine + 1, 0, ...insertion.lines)
  return lines
}

function backup(file) {
  const target = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  fs.copyFileSync(file, target)
  return target
}

async function confirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) => rl.question(question, resolve))
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

async function pick(discovered) {
  console.log('\n发现的 Gemini 3 路由：')
  discovered.forEach((candidate, index) => {
    console.log(`  ${index + 1}) ${candidate.source.name}  →  ${candidate.proxyName}  (${candidate.upstream})`)
    console.log(`     模型: ${candidate.models.map((model) => model.id).join(', ')}`)
  })
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) => rl.question('\n要镜像哪几条？(例如 1,2 或 all，回车取消) ', resolve))
  rl.close()
  if (!answer.trim() || /^(cancel|n|no)$/i.test(answer.trim())) return []
  if (/^all$/i.test(answer.trim())) return discovered
  const indexes = answer.split(/[,\s]+/).map((part) => Number(part) - 1)
  return discovered.filter((_, index) => indexes.includes(index))
}

function ensureInstalled(profile, args) {
  const pkg = readJson(profile.pkgPath)
  pkg.dependencies = pkg.dependencies || {}
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = pkg.dsh.profile.bundles || (pkg.dsh.profile.bundles = [])
  const hasDependency = Boolean(pkg.dependencies[PLUGIN_NAME])
  const hasBundle = bundles.includes(PLUGIN_NAME)

  if (args.dryRun) {
    if (!hasDependency) console.log(`  [dry-run] 将执行: dsh plugin --profile ${profile.name} add "${args.plugin}"`)
    if (!hasBundle) console.log(`  [dry-run] 将把 ${PLUGIN_NAME} 加入 dsh.profile.bundles`)
    return
  }

  if (!hasDependency) {
    console.log(`  · 安装依赖: dsh plugin --profile ${profile.name} add "${args.plugin}"`)
    const result = dsh(['plugin', '--profile', profile.name, 'add', args.plugin], { stdio: 'inherit' })
    if (result.error || result.status !== 0) fail('安装依赖失败；可手动执行上面的命令后重试')
  }

  const fresh = readJson(profile.pkgPath)
  fresh.dsh = fresh.dsh || {}
  fresh.dsh.profile = fresh.dsh.profile || {}
  const list = fresh.dsh.profile.bundles || (fresh.dsh.profile.bundles = [])
  if (!list.includes(PLUGIN_NAME)) {
    list.push(PLUGIN_NAME)
    writeJson(profile.pkgPath, fresh)
    console.log(`  · 已加入 dsh.profile.bundles`)
  } else {
    console.log('  · 依赖与 bundle 条目已存在')
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) return usage()
  const profile = loadProfile(args.profile)
  const lines = fs.readFileSync(profile.patchPath, 'utf8').split(/\r?\n/)
  const parsed = parseProviders(lines)
  if (!parsed) fail('在 cordis.patch.yml 中找不到 llm-pi-ai 的 providers 配置')

  const existing = new Set(parsed.providers.map((provider) => provider.name))

  if (args.uninstall) {
    const removals = parsed.providers
      .map((provider) => ({ provider }))
      .filter(({ provider }) => provider.name.endsWith('-proxy')
        && lines.slice(provider.startLine, provider.endLine + 1).some((line) => line.includes(HEADER)))
    if (!removals.length) {
      console.log('没有找到本脚本生成的 -proxy 路由，无需删除。')
      return
    }
    console.log('将删除: ' + removals.map(({ provider }) => provider.name).join(', '))
    if (!args.dryRun && !args.yes && !(await confirm('确认删除？[y/N] '))) return
    if (!args.dryRun) {
      const backupPath = backup(profile.patchPath)
      console.log('  · 备份: ' + backupPath)
      for (const { provider } of removals.sort((a, b) => b.provider.startLine - a.provider.startLine)) {
        lines.splice(provider.startLine, provider.endLine - provider.startLine + 1)
      }
      fs.writeFileSync(profile.patchPath, lines.join('\n'))
    }
    console.log('✓ 已删除 -proxy 路由。重启对应的 DSH 窗口后生效。')
    return
  }

  const discovered = discover(parsed.providers, args.port)
  const fresh = discovered.filter((candidate) => !existing.has(candidate.proxyName))
  const already = discovered.filter((candidate) => existing.has(candidate.proxyName))

  if (args.mode === 'list') {
    if (!discovered.length) {
      console.log('没有发现可镜像的 google-generative-ai 路由（需要非本机 baseURL 且含 gemini-3 模型）。')
      return
    }
    for (const candidate of discovered) {
      console.log(`${candidate.source.name}  →  ${candidate.proxyName}${existing.has(candidate.proxyName) ? '（已存在）' : ''}`)
      console.log(`  upstream: ${candidate.upstream}`)
      candidate.models.forEach((model) => console.log(`  model: ${model.id}`))
    }
    return
  }

  if (!args.mode) fail('请指定 --auto、--manual、--list 或 --uninstall（--help 查看用法）')

  console.log(`profile: ${profile.name}`)
  ensureInstalled(profile, args)

  if (!discovered.length) {
    console.log('没有发现可镜像的 google-generative-ai 路由。请先在该 profile 的模型设置里配好 Gemini 3 服务商。')
    return
  }
  if (already.length) console.log('已存在，跳过: ' + already.map((candidate) => candidate.proxyName).join(', '))

  let selected = fresh
  if (args.mode === 'manual') selected = await pick(fresh.length ? fresh : discovered)
  if (!selected.length) {
    console.log('没有需要新增的路由。')
    return
  }

  console.log('\n将新增:')
  for (const candidate of selected) {
    console.log(`  ${candidate.proxyName}  →  ${candidate.upstream}  (端口 ${candidate.port})`)
    for (const model of candidate.models) console.log(`      ${model.id}`)
  }
  if (args.dryRun) {
    console.log('\n[dry-run] 不会写入任何文件。')
    return
  }
  if (!args.yes && !(await confirm('写入 cordis.patch.yml？[y/N] '))) return

  const insertions = selected.map((candidate) => ({ afterLine: candidate.source.endLine, lines: buildProxyBlock(candidate) }))
  const backupPath = backup(profile.patchPath)
  console.log('  · 备份: ' + backupPath)
  insertBlocks(lines, insertions)
  fs.writeFileSync(profile.patchPath, lines.join('\n'))

  const checked = dumpConfig(profile.name)
  if (!checked.ok) {
    console.log('  ! 无法运行 dsh --dump-config 校验（' + String(checked.error) + '），请手动确认。')
    return
  }
  const missing = selected.filter((candidate) => !new RegExp(`^ {6}${candidate.proxyName}:\\s*$`, 'm').test(checked.text))
  if (missing.length) {
    fs.copyFileSync(backupPath, profile.patchPath)
    fail('校验失败，已回滚: ' + missing.map((candidate) => candidate.proxyName).join(', '))
  }
  console.log(`✓ 已写入并校验 ${selected.length} 条代理路由。重启 ${profile.name} 窗口（或整个 DSH）后生效。`)
  console.log('  之后在模型选择器里选带「(本地缓存)」的模型即可启用缓存。')
}

main().catch((error) => fail(error && error.stack ? error.stack : String(error)))
