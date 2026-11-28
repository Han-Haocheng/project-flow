// T-20261114112214：POST /api/project-flow/config（面板开关 UI 的真实写路由）。
// 断言 response 契约与台账事实（flow.json + config-audit.jsonl），不碰 client.js。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Readable } from 'node:stream'

import { execFileSync } from 'node:child_process'

import { initProject, loadContract } from '../packages/core/lib/core.mjs'
import { configAuditPath, contractRevision } from '../packages/core/lib/store/contract.mjs'
import { handleConfig } from '../packages/dsh-plugin/host/routes.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-config-route-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'config-' + label, noGates: true })
  return root
}

function makeCtx(roots) {
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => 'http://localhost' }
      if (name === 'workspaceRegistry') return { list: () => roots.map((root) => ({ path: root, title: path.basename(root) })) }
      if (name === 'workingDirectory') return { get: () => roots[0] }
      return undefined
    },
  }
}

function callConfig(ctx, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.url = '/api/project-flow/config'
  request.headers = { origin: 'http://localhost', host: 'localhost' }
  const response = {
    statusCode: 0,
    payload: '',
    setHeader() {},
    writeHead(code) { this.statusCode = code },
    end(chunk) { if (chunk !== undefined) this.payload += String(chunk) },
  }
  return { response, done: handleConfig(ctx, request, response).then(() => response) }
}

test('config route：写 dispatch.auto 走 writeContractConfig（CAS + 审计 + 响应契约）', async () => {
  const root = fresh('ok')
  const ctx = makeCtx([root])
  const revision = contractRevision(root)
  const { done } = callConfig(ctx, { root, key: 'dispatch.auto', value: true, expectedRevision: revision, actor: 'panel' })
  const response = await done
  assert.equal(response.statusCode, 200, response.payload)
  const body = JSON.parse(response.payload)
  assert.equal(body.ok, true)
  assert.equal(body.data.key, 'dispatch.auto')
  assert.equal(body.data.value, true)
  assert.equal(typeof body.data.revision, 'string')
  assert.equal(body.data.writtenRoot, root, '普通项目 writtenRoot = 项目根')
  assert.equal(loadContract(root).contract.dispatch.auto, true)
  const audit = fs.readFileSync(configAuditPath(root), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(audit.at(-1).key, 'dispatch.auto')
  assert.equal(audit.at(-1).to, true)
  assert.equal(audit.at(-1).actor, 'panel')
})

test('config route：linked worktree → writtenRoot 指主树且 containment 通过', async () => {
  const main = fresh('worktree-main')
  execFileSync('git', ['init', '-q'], { cwd: main })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: main })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: main })
  fs.writeFileSync(path.join(main, 'README.md'), 'x\n')
  execFileSync('git', ['add', 'README.md'], { cwd: main })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: main })
  const linked = main + '-linked'
  execFileSync('git', ['worktree', 'add', '-q', linked], { cwd: main })
  ROOTS.push(linked)
  const ctx = makeCtx([main, linked])
  const response = await callConfig(ctx, {
    root: linked,
    key: 'dispatch.auto',
    value: true,
    expectedRevision: contractRevision(main),
  }).done
  assert.equal(response.statusCode, 200, response.payload)
  const body = JSON.parse(response.payload)
  assert.equal(path.resolve(body.data.writtenRoot), path.resolve(main), 'writtenRoot 必须指主工作树')
  assert.equal(loadContract(main).contract.dispatch.auto, true, '写入落在主树')
})

test('config route：stale revision → 409 conflict；非法键/值 → 400；无 store/越界 root → 400', async () => {
  const root = fresh('errors')
  const ctx = makeCtx([root])
  const missing = await callConfig(ctx, { root, key: 'dispatch.auto', value: true }).done
  assert.equal(missing.statusCode, 400, missing.payload)
  const missingBody = JSON.parse(missing.payload)
  assert.match(missingBody.error.message, /expectedRevision is required.*GET \/api\/project-flow\/state/)
  // T-20261114190334：错误体自己给出可编程 revision（用户实测的死循环：让去 GET state，
  // 但 state 里没有 revision）。拿到就能直接重试，不需要再读一次。
  assert.equal(typeof missingBody.data.revision, 'string')
  assert.match(missingBody.data.revision, /^[0-9a-f]{16}$/)
  assert.equal(missingBody.data.revision, contractRevision(root), '错误体 revision = flow.json sha256 前 16')
  assert.equal(missingBody.data.expectedRevision, missingBody.data.revision)
  assert.ok(missingBody.error.message.includes(missingBody.data.revision), '文案也点名当前 revision')
  const retried = await callConfig(ctx, { root, key: 'dispatch.auto', value: true, expectedRevision: missingBody.data.revision }).done
  assert.equal(retried.statusCode, 200, retried.payload)

  const stale = await callConfig(ctx, { root, key: 'dispatch.auto', value: false, expectedRevision: '0000000000000000' }).done
  assert.equal(stale.statusCode, 409, stale.payload)
  const staleBody = JSON.parse(stale.payload)
  assert.equal(staleBody.data.revision, contractRevision(root), 'conflict 也回当前 revision，可机械重试')

  const badKey = await callConfig(ctx, { root, key: 'other.key', value: true, expectedRevision: contractRevision(root) }).done
  assert.equal(badKey.statusCode, 400)
  assert.match(JSON.parse(badKey.payload).error.message, /unsupported config key/)

  const badValue = await callConfig(ctx, { root, key: 'dispatch.auto', value: 'yes', expectedRevision: contractRevision(root) }).done
  assert.equal(badValue.statusCode, 400)

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-config-route-empty-'))
  ROOTS.push(empty)
  const emptyCtx = makeCtx([empty])
  const noStore = await callConfig(emptyCtx, { root: empty, key: 'dispatch.auto', value: true, expectedRevision: '0000000000000000' }).done
  assert.equal(noStore.statusCode, 400)
  assert.match(JSON.parse(noStore.payload).error.message, /no flow store/)

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-config-route-out-'))
  ROOTS.push(outside)
  const out = await callConfig(makeCtx([root]), { root: outside, key: 'dispatch.auto', value: true, expectedRevision: contractRevision(root) }).done
  assert.equal(out.statusCode, 400)
  assert.match(JSON.parse(out.payload).error.message, /neither a registered workspace|unknown-root/i)
})
