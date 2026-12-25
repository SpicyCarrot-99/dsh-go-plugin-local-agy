import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { apply } from '../lib/index.js'

// Only our disposable fixture runs. The executable, arguments and environment
// supplied by the plugin never reach a shell, AGY, a login or a real model.
test('a live TERM-resistant child keeps the panel locked until close', {
  skip: process.platform !== 'linux', timeout: 10000,
}, async t => {
  const spawnFixture = cp.spawn, children = []
  t.mock.method(cp, 'execFile', (...a) => a.at(-1)(new Error('offline fixture')))
  t.mock.method(cp, 'spawn', () => {
    const p = spawnFixture(process.execPath, ['-e', `
      process.on('SIGTERM', () => process.send('term'))
      process.send('ready')
      setTimeout(() => process.exit(0), 7000)
    `], { env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    children.push(p)
    return p
  })
  syncBuiltinESMExports()
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports()
    await Promise.all(children.map(async p => {
      if (p.exitCode !== null || p.signalCode !== null) return
      const closed = once(p, 'close')
      p.kill('SIGKILL'); await closed
    }))
  })

  let panel
  const ctx = { inject(_, cb) { cb(this) }, dshGo: { on() {}, panel(_, v) { panel = v } } }
  apply(ctx)
  const sc = {sessionId:'stop-confirmation'}, en = {locale:'en'}, a = panel.actions
  const snapshot = () => { let data; const off = panel.data(sc, v => { data=v }, en); off(); return data }
  a.editQuestion(sc, {...en, value:'fixture'})
  a.run(sc, en)
  const p = children[0]
  assert.deepEqual(await once(p, 'message'), ['ready', undefined])
  const term = once(p, 'message'), closed = once(p, 'close')
  const receipt = a.stop(sc,en)
  assert.deepEqual(await term, ['term', undefined])
  assert.equal(p.exitCode, null); assert.equal(p.signalCode, null)
  const pending = snapshot().status
  a.stop(sc,en); a.clearOutput(sc,en); a.run(sc,en)
  assert.equal(children.length, 1, 'a live child must block a second run in this session')
  assert.match(receipt.toast, /request|wait/i)
  assert.match(pending, /stopping|unconfirmed/i)
  assert.match(snapshot().status, /stopping|unconfirmed/i)
  const [code, signal] = await closed
  assert.equal(code, null); assert.equal(signal, 'SIGKILL')
  assert.doesNotMatch(snapshot().status, /stopping|unconfirmed|done/i)
  assert.match(snapshot().caption, /stopped/i)
  a.run(sc,en)
  assert.equal(children.length, 2)
})
