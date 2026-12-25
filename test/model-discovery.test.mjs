import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
let next = 0

const signed = (stdout = '') => ({ stdout })
const failed = (code, stderr = '') => ({ error: Object.assign(new Error('fake failure'), { code }), stderr })
const success = () => ({
  '--version': signed('Antigravity CLI version 1.6.0\n'),
  'login --status': signed('Signed in as fixture@example.invalid'),
  models: signed('gemini-4-test-low\tTest Low\n'),
})

async function lab(t, settings = {}, responses = success()) {
  // A separate Node test worker isolates this process-wide import substitution.
  const oldExec = cp.execFile, oldSpawn = cp.spawn, calls = []
  const state = fileURLToPath(new URL('../state/settings.json', import.meta.url))
  let disk = structuredClone(settings)
  const oldRead = fs.readFileSync
  t.mock.method(fs,'readFileSync',(file, ...args) => file === state ? JSON.stringify(disk) : oldRead.call(fs,file,...args))
  t.mock.method(fs,'mkdirSync',() => {})
  let staged
  const fakeFd = Symbol('staged settings'), originalOpen = fs.openSync, originalClose = fs.closeSync
  t.mock.method(fs,'openSync',(file,flags,...rest) => flags === 'wx' && String(file).endsWith('.tmp')
    ? fakeFd : originalOpen(file,flags,...rest))
  t.mock.method(fs,'closeSync',fd => { if (fd !== fakeFd) originalClose(fd) })
  t.mock.method(fs,'writeFileSync',(fd, bytes) => { assert.equal(fd,fakeFd); staged = JSON.parse(bytes) })
  t.mock.method(fs,'renameSync',(_tmp,file) => { assert.equal(file,state); disk = staged })
  t.after(() => { cp.execFile = oldExec; cp.spawn = oldSpawn; t.mock.restoreAll(); syncBuiltinESMExports() })
  cp.execFile = (exe, args, opts, cb) => {
    const command = args.join(' '); calls.push(command)
    const r = responses[command]
    assert.ok(r, 'unexpected subprocess: ' + command)
    setImmediate(() => cb(r.error || null, r.stdout || '', r.stderr || ''))
  }
  cp.spawn = () => { throw Error('test forbids real runs') }
  syncBuiltinESMExports()
  let panel
  const ctx = { inject: (_name, fn) => fn(ctx), dshGo: { on() {}, panel: (_, p) => { panel = p } } }
  const plugin = await import('../lib/index.js?catalog=' + next++)
  plugin.apply(ctx)
  const data = () => { let d; const stop = panel.data({}, v => { d = v }, { locale: 'en' }); stop(); return d }
  const refresh = () => panel.actions.refreshModels({}, { locale: 'en' })
  return { panel, data, calls, refresh, settings: async () => structuredClone(disk) }
}

test('before first result built-in options are suggestions, not verified availability', async t => {
  const x = await lab(t); const first = x.data()
  assert.equal(first.discovery?.catalog, 'builtin')
  assert.match(first.modelDesc, /unverified/)
  await x.refresh()
})

test('single flight probes only version, login and models; no identity stored or emitted', async t => {
  const x = await lab(t)
  await Promise.all([x.refresh(), x.refresh()])
  const d = x.data()
  assert.deepEqual(x.calls, ['--version','login --status','models'])
  assert.equal(d.discovery.installation, 'installed')
  assert.equal(d.discovery.version, '1.6.0'); assert.equal(d.discovery.login, 'in')
  assert.equal(d.discovery.catalog, 'live')
  assert.equal(d.model, 'gemini-4-test-low'); assert.match(d.modelDesc, /Requested:/)
  const disk = await x.settings()
  assert.ok(disk.modelsObservedAt > 0); assert.equal(disk.modelsObservedVersion, '1.6.0')
  assert.doesNotMatch(JSON.stringify([disk, d]), /fixture@example|signed in as/i)
})

test('stale legacy disk data remains explicitly historical after a missing binary', async t => {
  const x = await lab(t, {models:[{id:'old-1',label:'Old'}]}, {'--version':failed('ENOENT')})
  await x.refresh()
  const d = x.data()
  assert.deepEqual(x.calls, ['--version'])
  assert.equal(d.discovery.installation, 'missing'); assert.equal(d.discovery.login, 'unknown')
  assert.equal(d.discovery.catalog, 'history'); assert.match(d.modelDesc, /historical cache, unverified/)
})

test('failed refresh demotes a previous successful list, version and auth update independently', async t => {
  const r = success(), x = await lab(t, {}, r); await x.refresh()
  r['--version'] = signed('agy 1.6.1'); r['login --status'] = failed(1, 'Error: not signed in')
  r.models = failed(1, 'models not available')
  const toast = await x.refresh(), d = x.data()
  assert.match(toast.toast, /unverified/); assert.equal(d.discovery.catalog, 'history')
  assert.equal(d.discovery.version, '1.6.1'); assert.equal(d.discovery.observedVersion, '1.6.0')
  assert.equal(d.discovery.login, 'out')
})

test('unsupported login status is unknown; a separately enumerated list is not a backend receipt', async t => {
  const r = success(); r['login --status'] = failed(1, 'unknown flag: --status')
  const x = await lab(t, {}, r); await x.refresh(); const d = x.data()
  assert.equal(d.discovery.login, 'unknown'); assert.equal(d.discovery.catalog, 'live')
  assert.match(d.modelDesc,/listed by CLI/); assert.equal(d.actualModel, undefined)
})

test('diagnostic/header-only output cannot create current models', async t => {
  const r = success(); r.models = signed('Available models\nError fetching models\nrate-limit exceeded\n--help  options\n')
  const x = await lab(t, {}, r); await x.refresh(); assert.equal(x.data().discovery.catalog, 'builtin')
})

test('elapsed TTL invalidates both reported login and model list without touching the CLI', async t => {
  const x = await lab(t); await x.refresh(); const d = x.data(); const old = Date.now
  try {
    Date.now = () => d.discovery.observedAt + 300001
    assert.equal(x.data().discovery.catalog, 'history'); assert.equal(x.data().discovery.login, 'unknown')
    assert.deepEqual(x.calls, ['--version', 'login --status', 'models'])
  } finally { Date.now = old }
})

test('missing explicitly pinned model is never silently replaced by the returned model', async t => {
  const x = await lab(t, {model:'old-selected'}); await x.refresh()
  const d = x.data(); assert.equal(d.model, 'old-selected'); assert.equal(d.modelLabel,'old-selected')
  assert.equal(d.geminiTier, ''); assert.equal(d.otherTier,'')
  x.panel.actions.editQuestion({}, {value:{value:'x'}})
  const result = x.panel.actions.run({}, {locale:'en'})
  assert.match(result.toast, /not listed/i)
})

test('tab-delimited third-party IDs and compact aliases survive; prose diagnostics never become IDs', async t => {
  const r = success()
  r.models = signed('rate-limit exceeded\nid\tlabel\ngemini-4-first  Gemini First\nalpha\tLocal Alpha\nthird-party-v2\tThird Party\nalpha\tDuplicate\n')
  const x = await lab(t, {}, r); await x.refresh()
  const disk = await x.settings()
  assert.deepEqual(disk.models.map(m=>m.id), ['gemini-4-first','alpha','third-party-v2'])
})
