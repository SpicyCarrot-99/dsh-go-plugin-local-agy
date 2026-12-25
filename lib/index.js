// local-agy：在 dsh-go 面板里选 Antigravity CLI (agy) 的模型、看实时进度、取结果。
//
// 数据来源是 agy 的 --output-format stream-json：NDJSON 事件
//   init                      → 下发 tools / permission_mode / model
//   step_update(step_type)    → user_input / agent_response / tool / thinking …
//   result                    → 最终答案、耗时、token 用量
// 面板每 250ms 把快照推给 App（桥接近 4Hz 限流），思考、工具调用、流式文字均实时可见。
import { execFile, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE_DIR = join(HERE, '..', 'state')
const STATE_PATH = join(STATE_DIR, 'settings.json')

const AGY_BIN = process.env.AGY_BIN || 'agy'
const AGY_CWD = process.env.AGY_CWD || process.cwd()
const DEFAULT_TIMEOUT_MIN = (() => {
  const ms = Number(process.env.AGY_TIMEOUT_MS)
  if (Number.isFinite(ms) && ms > 0) return String(Math.max(1, Math.round(ms / 60_000)))
  return '10'
})()
// An absent or malformed default must not disable AGY's permission checks.
const DEFAULT_SKIP_PERMISSIONS = ['1', 'true', 'yes'].includes(
  String(process.env.AGY_SKIP_PERMISSIONS ?? '').trim().toLowerCase(),
)

const MAX_DISPLAY_ANSWER = 1800
const MAX_COPY_ANSWER = 8000
const MAX_INSERT_ANSWER = 2000
const MAX_LOG = 200
const FLUSH_MS = 250
const STOP_GRACE_MS = 2000
const MAX_SELECT_OPTIONS = 24

// 直接来自 `agy models` 的全量档位（27 个），作为离线兜底。
const BUILTIN_MODELS = [
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
]
const DEFAULT_MODEL = 'gemini-4-argon-medium'

const TOOL_ZH = {
  run_command: '执行命令', list_dir: '列目录', view_file: '读文件', find_by_name: '找文件',
  grep_search: '搜索代码', replace_file_content: '改文件', multi_replace_file_content: '批量改文件',
  write_to_file: '写文件', read_url_content: '读网页', search_web: '搜网', read_browser_page: '读页面',
  manage_task: '任务清单', invoke_subagent: '派子代理', generate_image: '画图', schedule: '定时任务',
  sed_file: '文本替换', notebook_edit: '改笔记', finish: '收尾',
}

function readSettings() {
  let text
  try { text = readFileSync(STATE_PATH, 'utf8') }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e }
  const raw = JSON.parse(text)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid settings')
  return raw
}
function loadSettings() {
  try { return readSettings() } catch { return {} }
}

function saveSettings(patch) {
  let owned
  try {
    // Do not replace an unreadable or malformed settings file with defaults.
    const next = { ...readSettings(), ...patch }
    mkdirSync(STATE_DIR, { recursive: true })
    const tmp = join(STATE_DIR, '.settings-' + randomUUID() + '.tmp')
    const fd = openSync(tmp, 'wx', 0o600)
    owned = tmp
    try { writeFileSync(fd, JSON.stringify(next, null, 2), 'utf8') }
    finally { closeSync(fd) }
    renameSync(tmp, STATE_PATH)
    owned = null
    return next
  } catch { return null }
  finally { if (owned) { try { unlinkSync(owned) } catch {} } }
}

// Disk data and built-ins are request suggestions, never a live availability receipt.
const isId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)
const scrubModels = rows => Array.isArray(rows) ? rows.filter(m =>
  m && isId(m.id) && typeof m.label === 'string' && m.label.length > 0 &&
  m.label.length <= 200 && !/[\x00-\x1f\x7f]/.test(m.label)) : []
const savedCatalog = loadSettings()
const priorModels = scrubModels(savedCatalog.models)
let cachedModels = priorModels.length ? priorModels : BUILTIN_MODELS
let observedAt = Number.isFinite(savedCatalog.modelsObservedAt) ? savedCatalog.modelsObservedAt : 0
let observedVersion = typeof savedCatalog.modelsObservedVersion === 'string' &&
  /^\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(savedCatalog.modelsObservedVersion)
  ? savedCatalog.modelsObservedVersion : ''
let source = priorModels.length ? 'history' : 'builtin'
let installation = 'unknown', installedVersion = '', login = 'unknown', probedAt = 0
let pendingProbe = null
const FRESH_MS = 5 * 60_000
const recent = t => t > 0 && Date.now() >= t && Date.now() - t < FRESH_MS
function evidence() {
  return {
    installation: recent(probedAt) ? installation : 'unknown',
    version: recent(probedAt) ? installedVersion : '',
    login: recent(probedAt) ? login : 'unknown',
    catalog: source === 'live' && !recent(observedAt) ? 'history' : source,
    observedAt, observedVersion, probing: !!pendingProbe,
  }
}
function describeEvidence(zh) {
  const e = evidence()
  const status = zh ? {
    installed: 'CLI 已检测', missing: 'CLI 路径或工作目录不存在', unknown: 'CLI 状态未知',
  } : { installed: 'CLI detected', missing: 'CLI or working directory not found', unknown: 'CLI unknown' }
  const auth = zh ? { in: '账户已登录', out: '账户未登录', unknown: '登录未知' } :
    { in: 'account signed in', out: 'account signed out', unknown: 'sign-in unknown' }
  const list = zh ? { live: '本次 CLI 列出', history: '历史缓存，未确认', builtin: '内置建议，未验证' } :
    { live: 'listed by CLI', history: 'historical cache, unverified', builtin: 'built-in suggestions, unverified' }
  return [status[e.installation] + (e.version ? ' ' + e.version : ''), auth[e.login],
    list[e.catalog] + ': ' + cachedModels.length +
      (e.catalog === 'history' && e.observedVersion ? ' (v' + e.observedVersion + ')' : '')].join(' · ')
}
const isGeminiModel = (id) => String(id).startsWith('gemini-')
const isModel = (id) => cachedModels.some((m) => m.id === id)
const modelOf = (id) => cachedModels.find((m) => m.id === id) ?? { id, label: id }

function splitModelGroups() {
  const gemini = []
  const other = []
  for (const m of cachedModels) {
    if (isGeminiModel(m.id)) {
      if (gemini.length < MAX_SELECT_OPTIONS) gemini.push({ label: m.label, value: m.id })
    } else if (other.length < MAX_SELECT_OPTIONS) {
      other.push({ label: m.label, value: m.id })
    }
  }
  return { gemini, other }
}

function parseAgyModelsOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  const parsed = []
  const seen = new Set()
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Fetching available models')) continue
    const tabIdx = line.indexOf('\t')
    let id = ''
    let label = ''
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim()
      label = line.slice(tabIdx + 1).trim()
    } else {
      const m = line.match(/^([a-z0-9._-]+)\s+(.+)$/i)
      if (!m) continue
      id = m[1].trim()
      label = m[2].trim()
    }
    // Ignore headings, prose diagnostics, flags and duplicate rows.
    const tabRow = tabIdx > 0 && !['id', 'model', 'name'].includes(id)
    const spacedRow = /^(?:gemini|claude|gpt|llama|mistral|deepseek|qwen)-/.test(id)
    if ((!tabRow && !spacedRow) || !scrubModels([{ id, label }]).length || seen.has(id)) continue
    seen.add(id)
    parsed.push({ id, label: label || id })
  }
  return parsed
}

function childEnv() {
  if (process.platform === 'win32') return { ...process.env }
  return {
    ...process.env,
    HOME: process.env.HOME || '/root',
    PATH: `/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ''}`,
  }
}

function probe(args, runFile) {
  return new Promise(resolve => {
    try {
      runFile(AGY_BIN, args, { cwd: AGY_CWD, env: childEnv(), timeout: 8000,
        maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
    } catch (error) { resolve({ error, stdout: '', stderr: '' }) }
  })
}

function refreshModelsAsync() {
  // Concurrent callers share a snapshot; old and new probe responses cannot race.
  if (pendingProbe) return pendingProbe
  probedAt = 0
  if (source === 'live') source = 'history'
  pendingProbe = (async () => {
    const runFile = execFile
    const ver = await probe(['--version'], runFile)
    const absent = ver.error?.code === 'ENOENT'
    const [auth, models] = absent ? [null, null] :
      await Promise.all([probe(['login', '--status'], runFile), probe(['models'], runFile)])
    const v = !ver.error && ver.stdout.trim().match(/^(?:(?:Antigravity(?: CLI)?|agy)(?:\s+version)?[\s/:]+)?v?(\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?)(?:\s+\([^()\r\n]*\))?$/i)
    installedVersion = v ? v[1] : ''
    installation = absent ? 'missing' : (!ver.error || (auth && !auth.error) || (models && !models.error)) ? 'installed' : 'unknown'
    // Exit 1 is the documented signed-out result. Operational/unsupported errors are not sign-out.
    const diag = auth ? (auth.stdout + '\n' + auth.stderr).trim() : ''
    login = !auth ? 'unknown' : !auth.error ? 'in' :
      auth.error.code === 1 && !auth.error.signal && !auth.error.killed &&
      (!diag || /not (?:signed|logged) in|no active (?:account|session)|unauthenticated/i.test(diag)) ? 'out' : 'unknown'
    probedAt = Date.now()
    const rows = models && !models.error ? parseAgyModelsOutput(models.stdout) : []
    if (!rows.length) return { ok: false, count: 0 }
    cachedModels = rows
    source = 'live'
    observedAt = probedAt
    observedVersion = installedVersion
    saveSettings({ models: rows, modelsObservedAt: observedAt, modelsObservedVersion: observedVersion })
    return { ok: true, count: rows.length }
  })().finally(() => { pendingProbe = null })
  return pendingProbe
}

// 会话状态
const runs = new Map()
const drafts = new Map()
const keyOf = (scope) => scope?.sessionId ?? 'default'

function blank() {
  return {
    status: 'idle', question: '', answer: '', fullAnswer: '', error: '',
    picked: '', steps: 0, tool: 0, thinking: 0, log: [],
    startedAt: 0, endedAt: 0, cancel: null, pending: '', copyOffset: 0, copyStart: 0, copyNumber: 0,
  }
}

function stateOf(key) {
  if (!runs.has(key)) runs.set(key, blank())
  return runs.get(key)
}

function pickedFor(key) {
  const saved = stateOf(key).picked || loadSettings().model
  // Never silently substitute a different model for a saved request.
  return isId(saved) ? saved : isModel(DEFAULT_MODEL) ? DEFAULT_MODEL : cachedModels[0].id
}

let permissionSaveFailed = false
function skipPermissionsSetting() {
  if (permissionSaveFailed) return false
  const v = loadSettings().skipPermissions
  return typeof v === 'boolean' ? v : DEFAULT_SKIP_PERMISSIONS
}

function timeoutMinSetting() {
  const v = String(loadSettings().timeoutMin ?? DEFAULT_TIMEOUT_MIN)
  return ['5', '10', '20', '30'].includes(v) ? v : DEFAULT_TIMEOUT_MIN
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g
const clean = (t) => String(t ?? '').replace(ANSI, '').replace(/\r/g, '')
const tail = (t, n) => (t.length <= n ? t : `…${t.slice(t.length - n)}`)

// DSH action limits are JavaScript string lengths, not Unicode code points.
// Keep each action within its existing limit without splitting a surrogate pair.
function splitBoundary(text, at) {
  if (at > 0 && at < text.length) {
    const prev = text.charCodeAt(at - 1), next = text.charCodeAt(at)
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return at - 1
  }
  return at
}
function answerChunk(full, start, max) {
  return full.slice(start, splitBoundary(full, Math.min(full.length, start + max)))
}
function headTail(s, zh) {
  if (s.length <= MAX_DISPLAY_ANSWER) return s
  const head = splitBoundary(s, 1200)
  const tailAt = s.length - 450
  const end = splitBoundary(s, tailAt) === tailAt ? tailAt : tailAt + 1
  const hint = s.length > MAX_COPY_ANSWER
    ? (zh ? '长文可分段复制' : 'copy in parts')
    : (zh ? '点「复制」可取全文' : 'use Copy for the full answer')
  return s.slice(0, head) + '\n\n…（' + (zh ? '中间省略；' : 'preview shortened; ') + hint + '）…\n\n' + s.slice(end)
}
function copyPart(state, mode, zh) {
  const full = state.fullAnswer
  if (!full) return { toast: zh ? '还没有结果' : 'No result yet' }
  if (mode !== 'first' && !state.copyOffset) return { toast: zh ? '请先点「复制」' : 'Use Copy first' }
  const start = mode === 'first' ? 0 : mode === 'retry' ? state.copyStart : state.copyOffset
  if (start >= full.length) return { toast: zh ? '没有下一段；可重取本段，或点「复制」从头开始' : 'No next part; retry this part or use Copy to start over' }
  const copy = answerChunk(full, start, MAX_COPY_ANSWER)
  if (mode !== 'retry') {
    state.copyStart = start
    state.copyOffset = start + copy.length
    state.copyNumber = mode === 'first' ? 1 : state.copyNumber + 1
  }
  // Returning `copy` requests a host clipboard write. It does not acknowledge one.
  const n = state.copyNumber
  const toast = state.copyOffset < full.length
    ? (zh ? `第 ${n} 段：请粘贴确认后再取下一段，未取得可在高级设置中重取本段` : `Part ${n}: paste to check before taking the next part. Use Advanced settings to retry this part.`)
    : start > 0
      ? (zh ? `第 ${n} 段（最后一段）：请粘贴确认，未取得可重取本段` : `Part ${n} (last): paste to check; retry this part if needed.`)
      : (zh ? '请粘贴确认，未取得可再次点「复制」' : 'Paste to check; use Copy again if needed.')
  return { copy, toast }
}

function localizeError(raw, zh = true) {
  const msg = clean(raw).trim()
  if (!msg) return ''
  if (!zh) return tail(msg, 300)
  if (/User location is not supported|FAILED_PRECONDITION/i.test(msg)) {
    return '当前网络地区不支持调用 Antigravity API，请切换网络后再试'
  }
  if (/ENOENT|not recognized|not found/i.test(msg)) {
    return '未找到 agy 命令，请确认已安装 Antigravity CLI 并加入 PATH（或设置 AGY_BIN）'
  }
  if (/UNAUTHENTICATED|oauth|login|401/i.test(msg)) {
    return 'agy 尚未登录或凭据已过期，请先在终端运行 agy 完成登录'
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(msg)) {
    return '当前模型额度不足或请求过于频繁，请切换其他模型档位再试'
  }
  if (/DEADLINE_EXCEEDED|ETIMEDOUT|ECONNRESET/i.test(msg)) {
    return '连接 Antigravity 服务超时，请检查网络连接'
  }
  return tail(msg, 300)
}

function pushLog(state, text) {
  const line = text.trim()
  if (line === '') return
  const last = state.log[state.log.length - 1]
  if (last && last.text === line) return
  state.log.push({ text: line, at: Date.now() })
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG)
}

function toolDetail(info) {
  const p = info?.parameters ?? {}
  const first = Object.values(p).find((v) => typeof v === 'string' && v.trim() !== '')
  return String(first ?? '').replace(/\s+/g, ' ').slice(0, 60)
}

function applyEvent(state, evt, zh = true) {
  const type = evt?.event
  if (type === 'init') {
    state.steps = 0
    return
  }
  if (type === 'step_update') {
    const s = evt.step_update ?? {}
    const idx = Number(s.step_index ?? 0)
    if (Number.isFinite(idx)) state.steps = Math.max(state.steps, idx)
    const kind = String(s.step_type ?? '')
    if (kind === 'tool') {
      const name = s.tool_name || s.tool_info?.name || 'tool'
      const label = TOOL_ZH[name] || name
      if (s.state === 'ACTIVE') {
        state.tool += 1
        const detail = toolDetail(s.tool_info)
        pushLog(state, `调用工具：${label}${detail ? ` — ${detail}` : ''}`)
      } else if (s.state === 'DONE') {
        const sec = s.duration_seconds ? ` · ${Number(s.duration_seconds).toFixed(1)}s` : ''
        pushLog(state, `完成：${label}${sec}`)
      }
      return
    }
    if (kind === 'thinking' || kind === 'reasoning') {
      if (s.state === 'ACTIVE') state.thinking += 1
      const d = clean(s.text_delta ?? '')
      if (d.trim()) pushLog(state, `思考：${d.trim().slice(0, 80)}`)
      return
    }
    if (kind === 'agent_response') {
      const d = clean(s.text_delta ?? '')
      if (d) state.pending += d
      return
    }
    if (kind === 'user_input' && s.state === 'DONE') {
      pushLog(state, '任务已交给 agy')
    }
    return
  }
}

function startRun(key, question, modelId, zh = true) {
  // The Map's current object is the run token. Never recycle an old run's state.
  const state = { ...blank(), status: 'running', question, picked: modelId, startedAt: Date.now() }
  runs.set(key, state)
  const current = () => runs.get(key) === state && (state.status === 'running' || state.status === 'stopping')

  const args = ['--model', modelId]
  if (skipPermissionsSetting()) args.push('--dangerously-skip-permissions')
  args.push('--output-format', 'stream-json', '--print', question)

  let child
  try {
    child = spawn(AGY_BIN, args, {
      cwd: AGY_CWD,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (error) {
    state.status = 'error'
    state.endedAt = Date.now()
    state.error = localizeError(error?.message ?? error, zh)
    return
  }
  pushLog(state, `请求档位：${modelId}`)

  let timer, stopTimer, stopReason = '', buf = '', errBuf = '', diagnostic = '', failure = '', result = null
  const outDecoder = new StringDecoder('utf8'), errDecoder = new StringDecoder('utf8')
  const explicitError = /^(?:AGY_ERROR|error):/i
  function fail(reason) {
    failure ||= localizeError(reason, zh)
    state.error = failure
  }
  function line(raw) {
    const t = raw.trim()
    if (!t) return
    if (explicitError.test(t)) return fail(t)
    let evt
    try { evt = JSON.parse(t) } catch {
      if (t.startsWith('{')) fail(zh ? '无效的 JSON 事件' : 'Invalid JSON event')
      return
    }
    if (result !== null) return fail(zh ? '终态后出现其他事件' : 'Event after terminal result')
    if (evt?.event === 'error') return fail(evt.error?.message || evt.error || 'agy error')
    if (evt?.event !== 'result') return applyEvent(state, evt, zh)
    result = evt.result ?? {}
    if (result.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim() || result.error) {
      fail(result.error || (zh ? '缺少有效的成功终态' : 'Invalid or unsuccessful result'))
    }
    const sec = result.duration_seconds ? ` · ${Number(result.duration_seconds).toFixed(1)}s` : ''
    const n = result.usage?.total_tokens
    pushLog(state, `结束${sec}${n ? ` · ${n} tokens` : ''}`)
  }
  function drain(text) {
    buf += text
    let i
    while ((i = buf.indexOf('\n')) !== -1) {
      line(buf.slice(0, i))
      buf = buf.slice(i + 1)
    }
  }
  function diagnosticLine(raw) {
    const d = clean(raw).trim()
    if (!d) return
    diagnostic = localizeError(d, zh)
    if (explicitError.test(d)) fail(d)
    else if (!failure) state.error = diagnostic
  }
  function drainErr(text) {
    const lines = (errBuf + text).split('\n')
    errBuf = lines.pop()
    for (const part of lines) diagnosticLine(part)
  }
  function onOut(chunk) { if (current() && !stopReason) drain(outDecoder.write(chunk)) }
  function onErr(chunk) { if (current() && !stopReason) drainErr(errDecoder.write(chunk)) }
  function settle(reason) {
    if (!current()) return
    clearTimeout(timer); clearTimeout(stopTimer)
    child.stdout.off('data', onOut); child.stderr.off('data', onErr)
    child.off('close', onClose); child.off('error', onError)
    // A stopped child can still raise an asynchronous EventEmitter 'error'.
    child.on('error', ignoreRetiredChildError)
    state.cancel = null
    state.endedAt = Date.now()
    state.status = reason ? 'error' : 'done'
    state.error = reason
    const received = typeof result?.response === 'string' ? result.response : ''
    // A valid terminal response may be more complete than its deltas even when
    // the subsequent process exit fails. Never present it as a finished run.
    state.fullAnswer = result?.status === 'SUCCESS' && !failure && received
      ? received : (state.pending || received)
    state.answer = headTail(state.fullAnswer, zh)
    state.pending = ''
    pushLog(state, reason ? '停止/失败' : '完成')
  }
  function onError(error) {
    if (!current()) return
    const message = localizeError(error?.message ?? error, zh) || 'agy error'
    // A failed signal is NOT proof that the child exited.
    if (stopReason) { state.error = message; return }
    if (Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
      fail(message); return
    }
    settle(message)
  }
  function onClose(code, signal) {
    if (!current()) return
    if (stopReason) { settle(stopReason); return }
    drain(outDecoder.end())
    line(buf)
    drainErr(errDecoder.end())
    diagnosticLine(errBuf)
    const exit = signal ? `agy ${signal}` : code !== 0 ? `agy ${zh ? '退出码' : 'exit code'} ${code}` : ''
    const missing = !result ? (zh ? '缺少最终 result 事件' : 'Missing terminal result') : ''
    const reason = [failure || missing, exit].filter(Boolean).join(' · ')
    settle(reason && diagnostic && diagnostic !== failure ? reason + ' · ' + diagnostic : reason)
  }
  function cancel(reason) {
    if (!current() || stopReason) return
    stopReason = reason
    state.status = 'stopping'
    state.error = ''
    clearTimeout(timer)
    pushLog(state, zh ? '已请求停止，等待进程退出' : 'Stop requested; waiting for process exit')
    // Retain the session lock and close listener. Ignore late protocol output.
    // Only the child we spawned is signalled, never a PID lookup or process group.
    stopTimer = setTimeout(() => {
      if (!current() || state.status !== 'stopping') return
      state.stopUnconfirmed = true
      if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0
          && child.exitCode === null && child.signalCode === null) {
        try {
          if (!child.kill('SIGKILL')) throw new Error('SIGKILL not delivered')
        } catch (e) { state.error = localizeError(e.message || e, zh) }
      }
    }, STOP_GRACE_MS)
    stopTimer.unref?.()
    try {
      if (!child.kill('SIGTERM')) throw new Error('SIGTERM not delivered')
    } catch (e) { if (current()) state.error = localizeError(e.message || e, zh) }
  }
  state.cancel = cancel
  child.stdout.on('data', onOut); child.stderr.on('data', onErr)
  child.on('error', onError); child.on('close', onClose)
  const minutes = timeoutMinSetting()
  timer = setTimeout(() => cancel(zh ? `超时（${minutes} 分钟）` : `Timed out (${minutes}m)`), Number(minutes) * 60_000)
  timer.unref?.()
}

function ignoreRetiredChildError() {}

function statusText(state, zh) {
  if (state.status === 'stopping') return state.stopUnconfirmed
    ? (zh ? '尚未确认进程退出' : 'Process exit unconfirmed')
    : (zh ? '正在停止，等待进程退出' : 'Stopping; waiting for process exit')
  if (state.status === 'running') {
    if (state.error) return zh ? '正在运行（有报错输出）' : 'Running (with stderr)'
    if (state.tool > 0 && state.steps > 0) return zh ? '正在调用工具 / 写答案' : 'Using tools / writing'
    if (state.steps > 0) return zh ? '正在思考与作答' : 'Thinking & answering'
    return zh ? '正在启动 agy…' : 'Starting agy…'
  }
  if (state.status === 'done') return zh ? '完成' : 'Done'
  if (state.status === 'error') {
    if (state.fullAnswer) return zh ? '未完成（已保留部分输出）' : 'Incomplete (partial output saved)'
    return zh ? '出错' : 'Failed'
  }
  return zh ? '还没运行' : 'Idle'
}

function readEventValue(event) {
  if (typeof event?.value === 'string') return event.value
  if (typeof event?.value?.value === 'string') return event.value.value
  if (typeof event?.value?.checked === 'boolean') return event.value.checked
  return event?.value?.value
}

function buildChildren(scope, caps) {
  const zh = !String(caps?.locale).startsWith('en')
  const { gemini, other } = splitModelGroups()
  return [
    {
      type: 'list',
      items: [
        { title: { $: 'data.modelLabel' }, subtitle: { $: 'data.modelDesc' }, icon: 'model' },
      ],
    },
    {
      type: 'textField',
      label: zh ? '任务内容' : 'Task prompt',
      placeholder: zh ? '输入要交给 agy 执行的任务…' : 'Describe what agy should do…',
      value: { $: 'data.question' },
      multiline: true,
      maxLines: 4,
      maxLength: 2000,
      onChange: 'editQuestion',
    },
    {
      type: 'select',
      label: zh ? `Gemini 模型（${gemini.length} 档）` : `Gemini (${gemini.length})`,
      value: { $: 'data.geminiTier' },
      options: gemini,
      onChange: 'pickModel',
    },
    {
      type: 'select',
      label: zh ? `其他模型（${other.length} 档）` : `Other models (${other.length})`,
      value: { $: 'data.otherTier' },
      options: other,
      onChange: 'pickModel',
    },
    {
      type: 'actions',
      items: [
        { label: zh ? '运行' : 'Run', action: 'run', icon: 'play', style: 'primary' },
        { label: zh ? '停止' : 'Stop', action: 'stop', icon: 'stop' },
        { label: zh ? '复制' : 'Copy', action: 'copyAnswer', icon: 'copy' },
        { label: zh ? '放输入框' : 'To box', action: 'insertAnswer', icon: 'paste' },
      ],
    },
    {
      type: 'progress',
      value: { $: 'data.pct' },
      max: 100,
      label: { $: 'data.status' },
      caption: { $: 'data.caption' },
      tone: 'info',
    },
    { type: 'text', text: { $: 'data.preview' }, tone: 'muted' },
    { type: 'list', items: { $: 'data.log' } },
    { type: 'text', text: { $: 'data.answer' } },
    {
      type: 'collapsible',
      label: zh ? '高级设置' : 'Advanced settings',
      expanded: false,
      children: [
        {
          type: 'toggle',
          label: zh ? '自动跳过权限确认（无人值守）' : 'Skip permission prompts',
          value: { $: 'data.skipPermissions' },
          onChange: 'toggleSkipPermissions',
        },
        {
          type: 'select',
          label: zh ? '超时时间' : 'Timeout',
          value: { $: 'data.timeoutMin' },
          options: [
            { label: zh ? '5 分钟' : '5 min', value: '5' },
            { label: zh ? '10 分钟' : '10 min', value: '10' },
            { label: zh ? '20 分钟' : '20 min', value: '20' },
            { label: zh ? '30 分钟' : '30 min', value: '30' },
          ],
          onChange: 'pickTimeout',
        },
        {
          type: 'actions',
          items: [
            { label: zh ? '重取本段' : 'Retry this part', action: 'retryCopyPart', icon: 'copy' },
            { label: zh ? '复制下一段' : 'Copy next part', action: 'copyNextAnswer', icon: 'copy' },
            { label: zh ? '刷新模型列表' : 'Refresh models', action: 'refreshModels', icon: 'refresh' },
            { label: zh ? '清空输出' : 'Clear output', action: 'clearOutput', icon: 'clear' },
          ],
        },
      ],
    },
  ]
}

export const name = 'local-agy'

export function apply(ctx) {
  refreshModelsAsync().catch(() => {})

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('agy-open', (scope, event) => {
      const zh = !String(event?.locale).startsWith('en')
      const key = keyOf(scope)
      const text = (scope?.draft ?? scope?.clipboard ?? '').trim()
      if (text !== '') drafts.set(key, text)
      const cur = (drafts.get(key) ?? '').trim()
      if (cur === '') {
        return { open: 'panel:agy-panel', toast: zh ? '先在输入框或面板写下要做的事' : 'Type a task first' }
      }
      return { open: 'panel:agy-panel' }
    })

    ctx.dshGo.panel('agy-panel', {
      view: (scope, caps) => ({ v: 2, type: 'stack', children: buildChildren(scope, caps) }),
      data: (scope, emit, caps) => {
        const key = keyOf(scope)
        const zh = !String(caps?.locale).startsWith('en')
        let last = ''
        const push = () => {
          const s = stateOf(key)
          const model = pickedFor(key)
          const secs = s.startedAt
            ? Math.max(0, Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000))
            : 0
          const pct = s.status === 'running' || s.status === 'stopping'
            ? Math.min(95, 5 + s.steps * 8 + Math.min(30, secs * 2))
            : s.status === 'done' || s.status === 'error' ? 100 : 0
          const payload = {
            question: drafts.get(key) ?? s.question ?? '',
            model,
            modelLabel: modelOf(model).label,
            modelDesc: `${zh ? '请求档位' : 'Requested'}: ${model} · ${describeEvidence(zh)}`,
            discovery: evidence(),
            geminiTier: isModel(model) && isGeminiModel(model) ? model : '',
            otherTier: isModel(model) && !isGeminiModel(model) ? model : '',
            skipPermissions: skipPermissionsSetting(),
            timeoutMin: timeoutMinSetting(),
            status: statusText(s, zh),
            caption: zh
              ? `第 ${s.steps} 步 · 工具 ${s.tool} 次 · ${secs}s${s.error ? ' · ' + s.error : ''}`
              : `step ${s.steps} · tool ${s.tool} · ${secs}s${s.error ? ' · ' + s.error : ''}`,
            pct,
            preview: s.status === 'stopping' ? (s.pending ? tail(s.pending, 800) : statusText(s, zh)) : s.status === 'running'
              ? (s.pending ? tail(s.pending, 800) : (zh ? '等 agy 第一段输出…' : 'waiting for agy…'))
              : (s.error || (zh ? '空闲' : 'idle')),
            log: s.log.slice(-8).map((l) => l.text),
            answer: s.answer || '',
          }
          const sig = JSON.stringify(payload)
          if (sig !== last) { last = sig; emit(payload) }
        }
        push()
        const timer = setInterval(push, FLUSH_MS)
        timer.unref?.()
        return () => clearInterval(timer)
      },
      actions: {
        editQuestion: (scope, event) => {
          const val = readEventValue(event)
          if (typeof val === 'string') {
            const key = keyOf(scope)
            drafts.set(key, val)
            stateOf(key).question = val
          }
          return {}
        },
        pickModel: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const value = String(readEventValue(event) ?? '')
          if (!isModel(value)) return { toast: zh ? '不认识的模型档位' : 'Unknown model' }
          if (!saveSettings({ model: value })) return { toast: zh ? '模型未保存，保留原选择' : 'Model not saved; previous selection retained', refresh: true }
          stateOf(keyOf(scope)).picked = value
          return { toast: modelOf(value).label, refresh: true }
        },
        toggleSkipPermissions: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const raw = typeof event?.value === 'boolean' ? event.value : readEventValue(event)
          const next = typeof raw === 'boolean' ? raw
            : raw === 'true' ? true : raw === 'false' ? false : undefined
          if (next === undefined) {
            return { toast: zh ? '未识别开关值，设置未改变' : 'Unknown toggle value; no change', refresh: true }
          }
          permissionSaveFailed = !saveSettings({ skipPermissions: next })
          if (permissionSaveFailed) {
            return {
              toast: zh ? '保存失败，本次进程不跳过权限确认；重启前请重试'
                : 'Setting not saved; prompts remain enabled in this process. Retry before restart.',
              refresh: true,
            }
          }
          return {
            toast: next
              ? (zh ? '已开启无人值守（跳过权限确认）' : 'Skip permissions enabled')
              : (zh ? '已关闭无人值守' : 'Skip permissions disabled'),
          }
        },
        pickTimeout: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const val = String(readEventValue(event) ?? '')
          if (!['5', '10', '20', '30'].includes(val)) return { toast: zh ? '无效的超时时间' : 'Invalid timeout' }
          if (!saveSettings({ timeoutMin: val })) return { toast: zh ? '超时时间未保存，保留原设置' : 'Timeout not saved; previous setting retained', refresh: true }
          return { toast: zh ? `超时已设为 ${val} 分钟` : `Timeout: ${val}m` }
        },
        refreshModels: async (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const res = await refreshModelsAsync()
          if (!res.ok) {
            return { toast: zh ? '未取得当前模型列表；显示内容未验证' : 'Current model list unavailable; suggestions unverified', refresh: true }
          }
          return { toast: zh ? `已刷新 ${res.count} 个模型` : `Refreshed ${res.count} models`, refresh: true }
        },
        clearOutput: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
          if (s.status === 'stopping') return { toast: statusText(s, zh) }
          if (s.status === 'running') return { toast: zh ? '任务运行中，请先停止' : 'Stop running task first' }
          Object.assign(s, blank(), { picked: s.picked })
          return { toast: zh ? '已清空' : 'Cleared' }
        },
        run: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const key = keyOf(scope)
          const s = stateOf(key)
          const question = (drafts.get(key) ?? s.question ?? '').trim()
          if (question === '') return { toast: zh ? '先输入要交给 agy 的任务' : 'Type a task first' }
          if (s.status === 'stopping') return { toast: statusText(s, zh) }
          if (s.status === 'running') return { toast: zh ? '已经在跑了，先停止' : 'Already running' }
          if (evidence().catalog === 'live' && !isModel(pickedFor(key))) {
            return { toast: zh ? '当前列表没有已选档位，请重新选择' : 'Requested model is not listed. Choose a model.' }
          }
          startRun(key, question, pickedFor(key), zh)
          return { toast: zh ? `已向 CLI 请求 ${pickedFor(key)}` : `Requested ${pickedFor(key)} from CLI`, refresh: true }
        },
        stop: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
          if (s.status === 'stopping') return { toast: statusText(s, zh) }
          if (s.status !== 'running') return { toast: zh ? '现在没有在跑的任务' : 'Nothing is running' }
          s.cancel?.(zh ? '已手动停止' : 'Stopped')
          return { toast: zh ? '已请求停止' : 'Stop requested', refresh: true }
        },
        copyAnswer: (scope, event) => copyPart(stateOf(keyOf(scope)), 'first', !String(event?.locale).startsWith('en')),
        retryCopyPart: (scope, event) => copyPart(stateOf(keyOf(scope)), 'retry', !String(event?.locale).startsWith('en')),
        copyNextAnswer: (scope, event) => copyPart(stateOf(keyOf(scope)), 'next', !String(event?.locale).startsWith('en')),
        insertAnswer: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const full = stateOf(keyOf(scope)).fullAnswer
          if (!full) return { toast: zh ? '还没有结果' : 'No result yet' }
          const insert = answerChunk(full, 0, MAX_INSERT_ANSWER)
          return { insert, toast: insert.length < full.length
            ? (zh ? '仅放入开头；要取完整内容请用复制' : 'Only the beginning was inserted; use Copy for the whole answer')
            : (zh ? '已放进输入框' : 'Added to composer') }
        },
      },
    })
  })
}
