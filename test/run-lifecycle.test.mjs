import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { apply } from '../lib/index.js'

class SimChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  signals = []
  kill(signal) { this.signals.push(signal); return true }
  event(evt) { this.stdout.write(JSON.stringify(evt) + '\n') }
  partial(t) { this.event({event:'step_update',step_update:{step_index:1,step_type:'agent_response',state:'DONE',text_delta:t}}) }
  result(status, response, error) { this.event({event:'result',result:{status,response,error}}) }
}

function fixture(t) {
  const children = [], timers = []
  t.mock.method(cp, 'spawn', () => { const p = new SimChild(); children.push(p); return p })
  t.mock.method(cp, 'execFile', (...args) => args.at(-1)(new Error('offline model discovery')))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  t.mock.method(globalThis, 'setTimeout', (cb) => {
    const timer = {cb, cleared:false, unref() {}}; timers.push(timer); return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => { if (timer) timer.cleared = true })
  let panel
  const ctx = {inject(_, cb) { cb(this) }, dshGo:{on() {}, panel(_, value) { panel = value }}}
  apply(ctx)
  const scope = { sessionId: t.name }, en = {locale:'en'}
  function snapshot() { let s; const off = panel.data(scope, value => {s=value}, en); off(); return s }
  function start(prompt) {
    panel.actions.editQuestion(scope, {...en, value:prompt})
    panel.actions.run(scope, en)
    return children.at(-1)
  }
  const action = (name, locale = 'en') => panel.actions[name](scope,{locale})
  const view = () => panel.view(scope,en)
  return {snapshot, start, timers, action, view, stop:() => panel.actions.stop(scope,en), copy:() => panel.actions.copyAnswer(scope,en)}
}

test('stop A then start B: queued callbacks from A never overwrite B or kill again', t => {
  const f = fixture(t), a = f.start('A')
  const queuedOut = a.stdout.listeners('data')[0], queuedErr = a.stderr.listeners('data')[0]
  const queuedClose = a.listeners('close')[0], queuedError = a.listeners('error')[0]
  a.partial('alpha'); f.stop()
  assert.match(f.snapshot().status, /stopping/i)
  a.emit('close', null, 'SIGTERM')
  assert.match(f.snapshot().status, /incomplete/i)
  assert.equal(f.copy().copy, 'alpha')
  const b = f.start('B'); b.partial('beta'); const before = f.snapshot()
  // Simulate output, close, an already-queued old timeout and late error.
  a.partial('obsolete'); a.stderr.write('error: old\n'); a.result('SUCCESS','A'); a.emit('close',0); f.timers[0].cb(); a.emit('error', Error('old'))
  queuedOut(Buffer.from('error: stale queued stdout\n')); queuedErr(Buffer.from('error: stale queued stderr\n'))
  queuedClose(17); queuedError(Error('stale queued error'))
  assert.equal(a.stdout.listenerCount('data'),0); assert.equal(a.stderr.listenerCount('data'),0); assert.equal(a.listenerCount('close'),0)
  const after = f.snapshot()
  assert.equal(after.status, before.status); assert.equal(after.preview,'beta'); assert.equal(after.answer,'')
  assert.deepEqual(a.signals,['SIGTERM']); assert.deepEqual(b.signals,[]); assert.ok(f.timers[0].cleared); assert.equal(f.timers[2].cleared,false)
  b.result('SUCCESS','B final'); b.emit('close',0); assert.equal(f.snapshot().status,'Done'); assert.equal(f.copy().copy,'B final')
  assert.ok(f.timers[2].cleared)
})

test('inner step DONE, partial + exit zero without outer result is incomplete', t => {
  const f = fixture(t), p = f.start('partial'); p.partial('half'); p.emit('close',0)
  assert.match(f.snapshot().status,/incomplete/i); assert.match(f.snapshot().caption,/result/i); assert.equal(f.copy().copy,'half')
})
test('outer ERROR and exit 17 retain both diagnosis and partial answer', t => {
  const f = fixture(t), p = f.start('broken'); p.partial('before failure'); p.result('ERROR','','request failed'); p.emit('close',17)
  assert.match(f.snapshot().status,/incomplete/i); assert.match(f.snapshot().caption,/17/); assert.match(f.snapshot().caption,/request failed/); assert.equal(f.copy().copy,'before failure')
})
test('successful terminal plus nonzero or signal is incomplete', t => {
  const f = fixture(t)
  for(const [code,signal] of [[17,null],[null,'SIGTERM']]) {
    const p=f.start('signal'); p.partial('usef'); p.result('SUCCESS','useful text'); p.emit('close',code,signal)
    assert.match(f.snapshot().status,/incomplete/i); assert.match(f.snapshot().caption,new RegExp(signal || code)); assert.equal(f.copy().copy,'useful text')
  }
})
test('timeout cannot become done even when child closes with SUCCESS and exit zero', t => {
  const f = fixture(t), p = f.start('timeout'); p.partial('draft'); f.timers[0].cb()
  p.result('SUCCESS','late'); p.emit('close',0); assert.deepEqual(p.signals,['SIGTERM'])
  assert.match(f.snapshot().status,/incomplete/i); assert.match(f.snapshot().caption,/timed out/i); assert.equal(f.copy().copy,'draft'); assert.ok(f.timers[0].cleared)
})
test('sticky explicit protocol errors and malformed final status fail closed', t => {
  const f = fixture(t)
  for(const error of [p=>p.result('ERROR','','broken'), p=>p.stderr.write('AGY_ERROR: broken\n'), p=>p.stdout.write('error: broken\n'), p=>p.result('UNKNOWN','partial')]) {
    const p = f.start('error + result'); p.partial('saved'); error(p); p.result('SUCCESS','not trustworthy'); p.emit('close',0)
    assert.match(f.snapshot().status,/incomplete/i); assert.equal(f.copy().copy,'saved')
  }
})
test('clean terminal success handles UTF-8 split, no trailing newline and benign diagnostics', t => {
  const f = fixture(t), p = f.start('success'); p.stderr.write('Loading extensions…\n'); p.partial('草')
  const line = Buffer.from(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'丙字营'}}))
  const at = line.indexOf(Buffer.from('丙'))+1; p.stdout.write(line.subarray(0,at)); p.stdout.write(line.subarray(at)); p.emit('close',0)
  assert.equal(f.snapshot().status,'Done'); assert.equal(f.copy().copy,'丙字营'); assert.ok(f.timers[0].cleared)
})
test('spawn error settles once without destroying buffered partial output', t => {
  const f = fixture(t), p = f.start('spawn error'); p.partial('draft'); p.emit('error',Error('spawn failure')); p.emit('close',-2)
  assert.match(f.snapshot().status,/incomplete/i); assert.match(f.snapshot().caption,/spawn failure/); assert.equal(f.copy().copy,'draft'); assert.ok(f.timers[0].cleared)
})

test('cancel error or expired grace never unlock without a close', t => {
  const f=fixture(t), p=f.start('keep lock')
  p.kill=() => { throw Error('signal not delivered') }
  f.stop()
  assert.match(f.snapshot().caption, /not delivered/)
  p.emit('error', Error('signal failed'))
  f.timers[1].cb()
  assert.match(f.snapshot().status, /unconfirmed/i)
  assert.equal(f.start('blocked'),p)
  assert.match(f.stop().toast, /unconfirmed/i)
  p.emit('close',0); assert.notEqual(f.start('new'),p)
})
test('synchronous close while signalling settles once and cancels escalation', t => {
  const f=fixture(t), p=f.start('sync')
  p.kill=sig=>{ p.signals.push(sig); p.emit('close',null,sig); return true }
  f.stop(); assert.match(f.snapshot().caption, /stopped/i); assert.ok(f.timers[1].cleared)
  const b=f.start('next'); f.timers[1].cb()
  assert.deepEqual(p.signals,['SIGTERM']); assert.deepEqual(b.signals,[])
})

test('short answer retains significant spaces and newlines in copy and insert', t => {
  const f=fixture(t), p=f.start('indent')
  const text='    first()\n\nsecond()\n'
  p.result('SUCCESS',text); p.emit('close',0)
  assert.equal(f.copy().copy,text)
  assert.equal(f.action('insertAnswer').insert,text)
})
test('long answer can be copied in bounded well-formed parts in order, then restarted', t => {
  const f=fixture(t), p=f.start('long result')
  const text='a'.repeat(7999)+'🌱'+'字'.repeat(7997)+'🌵END\n'
  p.result('SUCCESS',text); p.emit('close',0)
  assert.ok(!f.snapshot().answer.includes('可取全文'))
  assert.match(JSON.stringify(f.view()), /copyNextAnswer/)
  assert.equal(f.action('copyNextAnswer').copy, undefined)
  const chunks=[f.copy().copy]
  for (let i=0; i<3; ++i) {
    const page=f.action('copyNextAnswer')
    if (page.copy===undefined) break
    chunks.push(page.copy)
  }
  assert.equal(chunks.length,3)
  assert.ok(chunks.every(chunk=>chunk.length<=8000 && Buffer.from(chunk).toString()===chunk))
  assert.equal(chunks.join(''),text)
  assert.equal(f.action('copyNextAnswer').copy,undefined)
  assert.equal(f.copy().copy,chunks[0])
  // A new run must not inherit the cursor or allow copying the old answer.
  const fresh=f.start('next'); assert.equal(f.action('copyNextAnswer').copy,undefined)
  fresh.result('SUCCESS','new'); fresh.emit('close',0)
  assert.equal(f.action('copyNextAnswer').copy,undefined)
  assert.equal(f.copy().copy,'new')
})
test('composer cap and preview boundaries do not split astral characters', t => {
  const f=fixture(t), p=f.start('edge')
  const text='a'.repeat(1199)+'🌱'+'b'.repeat(798)+'🌱'+'c'.repeat(600)+'🌵'+'d'.repeat(449)
  p.result('SUCCESS',text); p.emit('close',0)
  const {insert,toast}=f.action('insertAnswer')
  assert.equal(insert,text.slice(0,1999)); assert.match(toast,/beginning/)
  assert.equal(Buffer.from(f.snapshot().answer).toString(),f.snapshot().answer)
  assert.equal(f.copy().copy,text)
})
test('exact cap copies once; unfinished output can be recovered without a fake success', t => {
  const f=fixture(t)
  let p=f.start('exact')
  const exact='x'.repeat(7998)+'🌱'
  p.result('SUCCESS',exact); p.emit('close',0)
  const handoff=f.copy(); assert.equal(handoff.copy,exact); assert.match(handoff.toast,/paste to check/i)
  assert.equal(f.action('copyNextAnswer').copy,undefined)
  p=f.start('partial'); const text='a'.repeat(8000)+'末尾\n'
  p.partial(text); p.emit('close',1)
  assert.match(f.snapshot().status,/incomplete/i)
  assert.equal(f.copy().copy+f.action('copyNextAnswer','zh').copy,text)
})

test('dropped host clipboard handoff can be reissued without advancing, including the last part', t => {
  const f=fixture(t), p=f.start('clipboard retry')
  const text='a'.repeat(7999)+'🌱'+'b'.repeat(7997)+'🌵tail'
  p.result('SUCCESS',text); p.emit('close',0)
  const canRetry=JSON.stringify(f.view()).includes('retryCopyPart')
  if (canRetry) assert.equal(f.action('retryCopyPart').copy,undefined)
  const first=f.copy(), second=f.action('copyNextAnswer','zh')
  const pasted=[first.copy] // The host dropped the second handoff.
  const retry=f.action(canRetry ? 'retryCopyPart' : 'copyNextAnswer')
  assert.equal(retry.copy===second.copy,true,'the selected second part must be retrievable without restarting')
  assert.ok(canRetry)
  assert.match(first.toast,/part 1/i); assert.match(second.toast,/第 2 段/)
  assert.doesNotMatch(first.toast,/copied/i); assert.doesNotMatch(second.toast,/已复制/)
  assert.match(retry.toast,/part 2/i)
  assert.equal(f.action('retryCopyPart','zh').copy,second.copy)
  pasted.push(retry.copy)
  const last=f.action('copyNextAnswer')
  assert.match(last.toast,/part 3/i); assert.match(last.toast,/last/i)
  pasted.push(last.copy); assert.equal(pasted.join(''),text)
  assert.equal(f.action('copyNextAnswer').copy,undefined)
  assert.equal(f.action('retryCopyPart').copy,last.copy)
  assert.equal(f.copy().copy,first.copy)
  assert.equal(f.action('retryCopyPart').copy,first.copy)
  f.action('clearOutput')
  assert.equal(f.action('retryCopyPart').copy,undefined)
  const fresh=f.start('new'); fresh.result('SUCCESS','other'); fresh.emit('close',0)
  assert.equal(f.action('retryCopyPart').copy,undefined)
})
