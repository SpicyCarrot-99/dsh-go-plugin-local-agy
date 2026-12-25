import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('panel toggle and spawned arguments agree on explicit permission opt-in', async (t) => {
  const savedEnv = process.env.AGY_SKIP_PERMISSIONS
  const settingsPath = fileURLToPath(new URL('../state/settings.json', import.meta.url))
  let settings, args
  const originalRead = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file !== settingsPath) return originalRead.call(fs, file, ...rest)
    return JSON.stringify(settings)
  })
  t.mock.method(cp, 'execFile', (...params) => {
    params.at(-1)(new Error('offline test'))
  })
  t.mock.method(cp, 'spawn', (_bin, actual) => {
    args = actual
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => true
    return proc
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (savedEnv === undefined) delete process.env.AGY_SKIP_PERMISSIONS
    else process.env.AGY_SKIP_PERMISSIONS = savedEnv
  })
  const cases = [
    [undefined, {}, false], ['', {}, false], ['typo', {}, false],
    ['0', {}, false], ['false', {}, false], ['no', {}, false],
    ['1', {}, true], [' TrUe ', {}, true], ['YES', {}, true],
    ['1', { skipPermissions: false }, false],
    ['0', { skipPermissions: true }, true],
    [undefined, { skipPermissions: 'true' }, false],
  ]
  for (const [i, [env, saved, allowed]] of cases.entries()) {
    await t.test('case ' + (i + 1) + ' (env=' + String(env) + ', saved=' + JSON.stringify(saved) + ')', async () => {
      settings = saved
      args = undefined
      if (env === undefined) delete process.env.AGY_SKIP_PERMISSIONS
      else process.env.AGY_SKIP_PERMISSIONS = env
      const { apply } = await import('../lib/index.js?permission-case=' + i)
      let panel
      const ctx = { inject: (_services, callback) => callback(ctx), dshGo: {
        on() {}, panel: (_id, value) => { panel = value },
      } }
      apply(ctx)
      const scope = { sessionId: 'offline' }
      let snapshot
      const dispose = panel.data(scope, value => { snapshot = value }, {})
      dispose()
      panel.actions.editQuestion(scope, { value: 'fixture' })
      panel.actions.run(scope, {})
      assert.ok(Array.isArray(args), 'run must call the mock process')
      assert.equal(args.includes('--dangerously-skip-permissions'), allowed)
      assert.equal(snapshot.skipPermissions, allowed)
    })
  }
})
