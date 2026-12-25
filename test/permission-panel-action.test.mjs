import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'

test('permission choices are explicit, idempotent and accurately reported', async t => {
  let disk = {}, fail = false, argv
  const originalRead = fs.readFileSync
  t.mock.method(fs,'readFileSync',(file, ...rest) => {
    if (typeof file === 'string' && /[\\/]state[\\/]settings\.json$/.test(file)) return JSON.stringify(disk)
    return originalRead.call(fs,file,...rest)
  })
  t.mock.method(fs,'mkdirSync',() => {})
  let staged
  const fakeFd = Symbol('staged settings'), originalOpen = fs.openSync, originalClose = fs.closeSync
  t.mock.method(fs,'openSync',(file,flags,...rest) => flags === 'wx' && String(file).endsWith('.tmp')
    ? fakeFd : originalOpen(file,flags,...rest))
  t.mock.method(fs,'closeSync',fd => { if (fd !== fakeFd) originalClose(fd) })
  t.mock.method(fs,'unlinkSync',() => {})
  t.mock.method(fs,'renameSync',() => { disk = staged })
  t.mock.method(fs,'writeFileSync',(_fd, bytes) => {
    if (fail) throw Object.assign(new Error('simulated write failure'), {code:'ENOSPC'})
    staged = JSON.parse(bytes)
  })
  t.mock.method(cp,'execFile',(...a)=>a.at(-1)(new Error('fixture only')))
  t.mock.method(cp,'spawn',(_exe,args)=>{
    argv=args; const child=new EventEmitter(); child.stdout=new EventEmitter()
    child.stderr=new EventEmitter(); child.kill=()=>true; return child
  })
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll(); syncBuiltinESMExports()})
  const {apply}=await import('../lib/index.js?panel-review')
  let panel
  const ctx={inject:(_s,cb)=>cb(ctx),dshGo:{on(){},panel:(_i,p)=>{panel=p}}}
  apply(ctx)
  const a=panel.actions, sc={sessionId:'repeat'}
  function action(value) { return a.toggleSkipPermissions(sc,{value,locale:'en'}) }
  await t.test('repeated explicit off remains off',()=>{
    disk={skipPermissions:false}
    action(false); assert.equal(disk.skipPermissions,false)
    action('false'); assert.equal(disk.skipPermissions,false)
  })
  await t.test('nested checked and nested value remain compatible',()=>{
    disk={skipPermissions:false}
    action({checked:true}); assert.equal(disk.skipPermissions,true)
    action({value:false}); assert.equal(disk.skipPermissions,false)
  })
  await t.test('ambiguous and absent input do not turn on unattended mode',()=>{
    disk={skipPermissions:false}
    action('unexpected'); assert.equal(disk.skipPermissions,false)
    action(undefined); assert.equal(disk.skipPermissions,false)
  })
  await t.test('write failure does not claim success or launch unattended in this process',()=>{
    disk={skipPermissions:true}; fail=true
    const res=action({checked:false})
    assert.match(res.toast,/not saved|save failed/i)
    a.editQuestion(sc,{value:'fixture'}); a.run(sc,{})
    assert.ok(argv); assert.ok(!argv.includes('--dangerously-skip-permissions'))
    a.stop(sc,{})
    fail=false; action({checked:true}); assert.equal(disk.skipPermissions,true)
  })
})
