import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import cp from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { syncBuiltinESMExports } from 'node:module'

// Each application is copied to a new directory, never the installed state.
async function fixture(t, initial) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-pref-test-'))
  const state = join(root, 'state'), file = join(state, 'settings.json')
  fs.mkdirSync(state); fs.mkdirSync(join(root, 'lib'))
  const plugin = join(root, 'lib', 'panel.mjs')
  fs.copyFileSync(new URL('../lib/index.js', import.meta.url), plugin)
  if (initial !== undefined) fs.writeFileSync(file, initial)
  t.mock.method(cp, 'execFile', (...args) => args.at(-1)(Object.assign(Error('fixture'), {code:'ENOENT'})))
  t.mock.method(cp, 'spawn', () => { throw Error('no live AGY allowed') })
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(root, {recursive:true, force:true}) })
  syncBuiltinESMExports()
  let panel
  const { apply } = await import(pathToFileURL(plugin))
  const ctx = { inject(_, cb) { cb(ctx) }, dshGo: { on() {}, panel(_, p) { panel=p } } }
  apply(ctx)
  const snapshot = () => { let data; panel.data({}, x => data=x, {locale:'en'})(); return data }
  return { actions: panel.actions, file, state, snapshot }
}
const initial = JSON.stringify({timeoutMin:'10', model:'gemini-4-argon-high', skipPermissions:false, other:{saved:true}})
const ev = value => ({locale:'en', value})
test('mid-write ENOSPC leaves exact old bytes, no temp files, and no false timeout confirmation', async t => {
  const x = await fixture(t, initial)
  const real = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (file, bytes, opts) => {
    real(file, String(bytes).slice(0, 4), opts)
    throw Object.assign(Error('test full volume'), {code:'ENOSPC'})
  }); syncBuiltinESMExports()
  const receipt = x.actions.pickTimeout({}, ev('5'))
  assert.equal(fs.readFileSync(x.file, 'utf8'), initial)
  assert.deepEqual(fs.readdirSync(x.state), ['settings.json'])
  assert.match(receipt.toast, /not saved/i); assert.equal(x.snapshot().timeoutMin, '10')
})
test('model selection is not applied or reported as saved when the final rename fails', async t => {
  const x = await fixture(t, initial)
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error('test locked file'), {code:'EBUSY'}) })
  syncBuiltinESMExports()
  const receipt = x.actions.pickModel({}, ev('gemini-4-hydrogen-low'))
  assert.match(receipt.toast, /not saved/i); assert.equal(x.snapshot().model, 'gemini-4-argon-high')
  assert.equal(fs.readFileSync(x.file, 'utf8'), initial); assert.deepEqual(fs.readdirSync(x.state), ['settings.json'])
})
test('malformed existing settings are preserved instead of silently replaced', async t => {
  const x = await fixture(t, '{"unfinished"')
  assert.match(x.actions.pickTimeout({}, ev('30')).toast, /not saved/i)
  assert.equal(fs.readFileSync(x.file,'utf8'), '{"unfinished"')
})
test('new settings and updates survive reload and preserve other fields', async t => {
  const x = await fixture(t, undefined)
  x.actions.pickTimeout({}, ev('5')); assert.equal(JSON.parse(fs.readFileSync(x.file)).timeoutMin, '5')
  fs.writeFileSync(x.file, initial)
  x.actions.pickModel({}, ev('gemini-4-hydrogen-low'))
  assert.deepEqual(JSON.parse(fs.readFileSync(x.file)), {...JSON.parse(initial), model:'gemini-4-hydrogen-low'})
  assert.deepEqual(fs.readdirSync(x.state), ['settings.json'])
})
