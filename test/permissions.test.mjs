import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, cpSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'

const flag = '--dangerously-skip-permissions'

for (const [name, env, saved, events, expected] of [
  ['fresh install', null, undefined, [], false],
  ['unknown environment value', 'tru', undefined, [], false],
  ['empty environment value', '', undefined, [], false],
  ['explicit environment opt-in', 'true', undefined, [], true],
  ['saved opt-out wins', '1', false, [], false],
  ['saved preference retained', null, true, [], true],
  ['malformed events cannot enable unattended execution', null, undefined, [{}, {value:'bogus'}], false],
  ['direct false is idempotent', null, undefined, [{value:false}, {value:false}], false],
  ['nested switch event can disable', 'true', undefined, [{value:{checked:false}}], false],
]) {
  test(name, async t => {
    const original = process.env.AGY_SKIP_PERMISSIONS
    const fixture = mkdtempSync(join(tmpdir(), 'local-agy-panel-test-'))
    t.after(() => {
      if (original === undefined) delete process.env.AGY_SKIP_PERMISSIONS
      else process.env.AGY_SKIP_PERMISSIONS = original
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(fixture, { recursive: true, force: true })
    })
    if (env === null) delete process.env.AGY_SKIP_PERMISSIONS
    else process.env.AGY_SKIP_PERMISSIONS = env
    mkdirSync(join(fixture, 'lib'))
    cpSync(new URL('../lib/index.js', import.meta.url), join(fixture, 'lib', 'index.mjs'))
    if (saved !== undefined) {
      mkdirSync(join(fixture, 'state'))
      writeFileSync(join(fixture, 'state', 'settings.json'), JSON.stringify({skipPermissions: saved}))
    }
    let argv
    t.mock.method(childProcess, 'execFile', (_bin, _args, _opts, cb) => cb(new Error('offline')))
    t.mock.method(childProcess, 'spawn', (_bin, args) => {
      argv = args
      return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    })
    syncBuiltinESMExports()
    const {apply} = await import(pathToFileURL(join(fixture, 'lib', 'index.mjs')).href)
    let panel
    apply({inject: (_deps, cb) => cb({ dshGo: {on() {}, panel: (_id, p) => {panel = p}} })})
    const scope = { sessionId: 'fixture' }
    for (const event of events) panel.actions.toggleSkipPermissions(scope, event)
    let shown
    const dispose = panel.data(scope, data => { shown = data.skipPermissions }, {locale:'en'})
    dispose()
    panel.actions.editQuestion(scope, {value: 'offline fixture'})
    panel.actions.run(scope, {locale:'en'})
    assert.equal(shown, expected)
    assert.ok(argv, 'run invoked the mock CLI')
    assert.equal(argv.includes(flag), expected)
  })
}
