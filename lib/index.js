// local-agy：在 dsh-go 面板里选 Antigravity CLI (agy) 的模型、看实时进度、取结果。
//
// 数据来源是 agy 的 --output-format stream-json：NDJSON 事件
//   init                      → 下发 tools / permission_mode / model
//   step_update(step_type)    → user_input / agent_response / tool / thinking …
//   result                    → 最终答案、耗时、token 用量
// 面板每 250ms 把快照推给 App（桥接近 4Hz 限流），思考、工具调用、流式文字均实时可见。
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const DEFAULT_SKIP_PERMISSIONS = ['1', 'true', 'yes'].includes(
  String(process.env.AGY_SKIP_PERMISSIONS ?? '').trim().toLowerCase(),
)

const MAX_DISPLAY_ANSWER = 1800
const MAX_COPY_ANSWER = 8000
const MAX_INSERT_ANSWER = 2000
const MAX_LOG = 200
const FLUSH_MS = 250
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

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
    if (raw && typeof raw === 'object') return raw
  } catch {}
  return {}
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch }
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(STATE_PATH, JSON.stringify(next, null, 2))
  } catch {}
  return next
}

let cachedModels = (() => {
  const saved = loadSettings().models
  if (Array.isArray(saved) && saved.length > 0) {
    const valid = saved.filter((m) => m && typeof m.id === 'string' && typeof m.label === 'string')
    if (valid.length > 0) return valid
  }
  return BUILTIN_MODELS
})()

const isGeminiModel = (id) => String(id).startsWith('gemini-')
const getModels = () => cachedModels
const isModel = (id) => cachedModels.some((m) => m.id === id)
const modelOf = (id) => cachedModels.find((m) => m.id === id) ?? cachedModels[0] ?? BUILTIN_MODELS[0]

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
    if (!id || !/^[a-z0-9._-]+$/i.test(id) || seen.has(id)) continue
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

function refreshModelsAsync() {
  return new Promise((resolve) => {
    execFile(
      AGY_BIN,
      ['models'],
      { cwd: AGY_CWD, env: childEnv(), timeout: 15_000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve({ ok: false, count: cachedModels.length, error: err.message })
        const list = parseAgyModelsOutput(stdout)
        if (list.length === 0) return resolve({ ok: false, count: cachedModels.length, error: 'empty' })
        cachedModels = list
        saveSettings({ models: list })
        resolve({ ok: true, count: list.length })
      },
    )
  })
}

// 会话状态
const runs = new Map()
const drafts = new Map()
const keyOf = (scope) => scope?.sessionId ?? 'default'

function blank() {
  return {
    status: 'idle', question: '', answer: '', fullAnswer: '', error: '',
    picked: '', steps: 0, tool: 0, thinking: 0, log: [],
    startedAt: 0, endedAt: 0, child: null, pending: '',
  }
}

function stateOf(key) {
  if (!runs.has(key)) runs.set(key, blank())
  return runs.get(key)
}

function pickedFor(key) {
  const saved = stateOf(key).picked || loadSettings().model
  return isModel(saved) ? saved : DEFAULT_MODEL
}

function skipPermissionsSetting() {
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

function headTail(text, maxLen = MAX_DISPLAY_ANSWER) {
  const s = String(text ?? '')
  if (s.length <= maxLen) return s
  const headLen = 1200
  const tailLen = 450
  const omitted = s.length - headLen - tailLen
  return `${s.slice(0, headLen)}\n\n…（中间省略 ${omitted} 字，点「复制」可取全文）…\n\n${s.slice(s.length - tailLen)}`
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
  if (type === 'result') {
    const r = evt.result ?? {}
    state.pending = ''
    if (r.status === 'SUCCESS' && typeof r.response === 'string') {
      state.fullAnswer = r.response
      state.answer = headTail(r.response, MAX_DISPLAY_ANSWER)
    } else if (r.status === 'ERROR' && r.error) {
      state.error = localizeError(r.error, zh)
    }
    const sec = r.duration_seconds ? ` · ${Number(r.duration_seconds).toFixed(1)}s` : ''
    const u = r.usage ?? {}
    pushLog(state, `结束${sec}${u.total_tokens ? ` · ${u.total_tokens} tokens` : ''}`)
  }
}

function startRun(key, question, modelId, zh = true) {
  const state = stateOf(key)
  if (state.status === 'running') {
    try { state.child?.kill('SIGTERM') } catch {}
  }
  const fresh = blank()
  Object.assign(state, fresh, {
    status: 'running',
    question,
    picked: modelId,
    startedAt: Date.now(),
  })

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
    state.error = localizeError(error?.message ?? error, zh)
    return
  }
  state.child = child
  pushLog(state, `启动 ${modelOf(modelId).label}`)

  let buf = ''
  let err = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line === '') continue
      if (line.startsWith('AGY_ERROR:') || line.startsWith('error:')) {
        state.error = localizeError(line, zh)
        continue
      }
      try { applyEvent(state, JSON.parse(line), zh) } catch { /* 非 JSON 行忽略 */ }
    }
  })
  child.stderr.on('data', (chunk) => {
    err += chunk.toString()
    const t = clean(err).trim()
    if (t !== '') state.error = localizeError(t, zh)
  })
  child.on('error', (error) => {
    state.status = 'error'
    state.error = localizeError(error?.message ?? error, zh)
    state.endedAt = Date.now()
  })
  child.on('close', (code) => {
    state.child = null
    state.endedAt = Date.now()
    if (state.pending && !state.fullAnswer) {
      state.fullAnswer = state.pending
      state.answer = headTail(state.pending, MAX_DISPLAY_ANSWER)
    }
    if (code === 0 && state.fullAnswer.trim() !== '') {
      state.status = 'done'
      state.error = ''
    } else if (state.status !== 'error') {
      state.status = 'error'
      if (state.fullAnswer.trim() !== '') {
        state.answer = headTail(state.fullAnswer, MAX_DISPLAY_ANSWER)
      } else {
        state.error = state.error || (code === 0 ? (zh ? 'agy 没有输出内容' : 'Empty output') : `agy 退出码 ${code}`)
      }
    }
    pushLog(state, state.status === 'done' ? '完成' : '停止/失败')
  })

  const timeoutMs = Number(timeoutMinSetting()) * 60_000
  const timer = setTimeout(() => {
    try { child.kill('SIGTERM') } catch {}
    if (state.status === 'running') {
      state.status = 'error'
      state.error = zh ? `超时，已停止（${timeoutMinSetting()} 分钟）` : `Timed out (${timeoutMinSetting()}m)`
    }
  }, timeoutMs)
  timer.unref?.()
}

function statusText(state, zh) {
  if (state.status === 'running') {
    if (state.error) return zh ? '正在运行（有报错输出）' : 'Running (with stderr)'
    if (state.tool > 0 && state.steps > 0) return zh ? '正在调用工具 / 写答案' : 'Using tools / writing'
    if (state.steps > 0) return zh ? '正在思考与作答' : 'Thinking & answering'
    return zh ? '正在启动 agy…' : 'Starting agy…'
  }
  if (state.status === 'done') return zh ? '完成' : 'Done'
  if (state.status === 'error') return zh ? '出错' : 'Failed'
  return zh ? '还没运行' : 'Idle'
}

function readEventValue(event) {
  if (typeof event?.value === 'string' || typeof event?.value === 'boolean') return event.value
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
      label: zh ? `Claude / GPT 模型（${other.length} 档）` : `Claude / GPT (${other.length})`,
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
          const pct = s.status === 'running'
            ? Math.min(95, 5 + s.steps * 8 + Math.min(30, secs * 2))
            : s.status === 'done' || s.status === 'error' ? 100 : 0
          const payload = {
            question: drafts.get(key) ?? s.question ?? '',
            model,
            modelLabel: modelOf(model).label,
            modelDesc: `${model} · ${getModels().length} ${zh ? '档可用' : 'models'}`,
            geminiTier: isGeminiModel(model) ? model : '',
            otherTier: isGeminiModel(model) ? '' : model,
            skipPermissions: skipPermissionsSetting(),
            timeoutMin: timeoutMinSetting(),
            status: statusText(s, zh),
            caption: zh
              ? `第 ${s.steps} 步 · 工具 ${s.tool} 次 · ${secs}s${s.error ? ' · ' + s.error : ''}`
              : `step ${s.steps} · tool ${s.tool} · ${secs}s${s.error ? ' · ' + s.error : ''}`,
            pct,
            preview: s.status === 'running'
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
          saveSettings({ model: value })
          stateOf(keyOf(scope)).picked = value
          return { toast: modelOf(value).label, refresh: true }
        },
        toggleSkipPermissions: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const raw = readEventValue(event)
          if (typeof raw !== 'boolean') return { refresh: true }
          const next = raw
          saveSettings({ skipPermissions: next })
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
          saveSettings({ timeoutMin: val })
          return { toast: zh ? `超时已设为 ${val} 分钟` : `Timeout: ${val}m` }
        },
        refreshModels: async (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const res = await refreshModelsAsync()
          if (!res.ok) {
            return { toast: zh ? `刷新失败，继续使用内置 ${res.count} 档` : `Refresh failed (${res.count} cached)` }
          }
          return { toast: zh ? `已刷新 ${res.count} 个模型` : `Refreshed ${res.count} models`, refresh: true }
        },
        clearOutput: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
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
          if (s.status === 'running') return { toast: zh ? '已经在跑了，先停止' : 'Already running' }
          startRun(key, question, pickedFor(key), zh)
          return { toast: zh ? `${modelOf(pickedFor(key)).label} 开始干活` : `${pickedFor(key)} started`, refresh: true }
        },
        stop: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
          if (s.status !== 'running') return { toast: zh ? '现在没有在跑的任务' : 'Nothing is running' }
          try { s.child?.kill('SIGTERM') } catch {}
          s.status = 'error'
          s.error = zh ? '已手动停止' : 'Stopped'
          return { toast: zh ? '已停止' : 'Stopped', refresh: true }
        },
        copyAnswer: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
          const full = (s.fullAnswer || s.answer || '').trim()
          if (full === '') return { toast: zh ? '还没有结果' : 'No result yet' }
          return { copy: full.slice(0, MAX_COPY_ANSWER), toast: zh ? '已复制' : 'Copied' }
        },
        insertAnswer: (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          const s = stateOf(keyOf(scope))
          const full = (s.fullAnswer || s.answer || '').trim()
          if (full === '') return { toast: zh ? '还没有结果' : 'No result yet' }
          return { insert: full.slice(0, MAX_INSERT_ANSWER), toast: zh ? '已放进输入框' : 'Added to composer' }
        },
      },
    })
  })
}
