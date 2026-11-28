import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const roots=[]
after(()=>{for(const d of roots){try{fs.rmSync(d,{recursive:true,force:true})}catch{}}})
import { checkDocsSync } from '../packages/core/lib/gates/docs-sync.mjs'

function tmp(label){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'docs-sync-'+label+'-')); roots.push(root)
  fs.mkdirSync(path.join(root,'docs'))
  return root
}

test('变异 A/B：文档写不存在的命令/工具必须被列出（warn 档也可见）', () => {
  const root=tmp('cmd'); fs.writeFileSync(path.join(root,'docs/bad.md'),'用 node packages/cli/bin/flow.mjs bogus-cmd 和 flow_bogus_tool 试试\n当前 99 条命令\n')
  const r=checkDocsSync(root,{commandKeys:['task.list'],toolNames:['flow_task']})
  assert.ok(r.issues.some(i=>i.code==='unknown-command'&&i.name==='bogus-cmd'))
  assert.ok(r.issues.some(i=>i.code==='unknown-tool'&&i.name==='flow_bogus_tool'))
  assert.ok(r.numericReport.length>=1,'数字只报告')
  const clean=checkDocsSync(root,{commandKeys:['bogus-cmd'],toolNames:['flow_bogus_tool']})
  assert.equal(clean.issues.length,0)
})

test('变异 C：文档写 MODES 外的模式名必须被列出', () => {
  const root=tmp('mode')
  fs.writeFileSync(path.join(root,'docs/mode.md'),'切换：`flow mode simple|full`\n`flow mode bogus`\n合法：`flow mode set multi`\n旧写法：`flow mode full` 是兼容别名\n')
  const truth={commandKeys:['task.list'],toolNames:['flow_task'],modes:['uninitialized','simple','multi'],gateSteps:12}
  const r=checkDocsSync(root,truth)
  assert.deepEqual(r.issues.filter(i=>i.code==='unknown-mode').map(i=>i.name).sort(),['bogus','full'])
  const ok=checkDocsSync(root,{...truth,modes:['uninitialized','simple','multi','full','bogus']})
  assert.equal(ok.issues.filter(i=>i.code==='unknown-mode').length,0)
  const skipped=checkDocsSync(root,{commandKeys:['task.list'],toolNames:['flow_task']})
  assert.equal(skipped.issues.filter(i=>i.code==='unknown-mode').length,0,'未给 modes 真源时 C 跳过')
})

test('变异 D：文档声称的 precommit 步数与台账种子不一致必须被列出', () => {
  const root=tmp('steps')
  fs.writeFileSync(path.join(root,'docs/steps.md'),'| precommit | 当前 11 步，含 card-format (warn) |\n')
  const truth={commandKeys:['task.list'],toolNames:['flow_task'],gateSteps:12}
  const r=checkDocsSync(root,truth)
  assert.ok(r.issues.some(i=>i.code==='gate-step-count-drift'&&i.name==='11'))
  const ok=checkDocsSync(root,{...truth,gateSteps:11})
  assert.equal(ok.issues.filter(i=>i.code==='gate-step-count-drift').length,0)
  const skipped=checkDocsSync(root,{commandKeys:['task.list'],toolNames:['flow_task']})
  assert.equal(skipped.issues.filter(i=>i.code==='gate-step-count-drift').length,0,'未给 gateSteps 真源时 D 跳过')
})
