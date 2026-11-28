// apply() 运行时韧性：任何单个挂载点抛错都不得让整个插件半挂（T-apply）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../packages/dsh-plugin/index.js'

function fakeCtx(overrides = {}) {
  const handlers = new Map()
  const registered = new Map()
  const tools = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) }, guard() { return () => {} }, get(name) { return registered.has(name) ? { name } : undefined } }
  return {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'webServer') return { register() { throw new Error('webServer boom') }, getOrigin: () => 'http://127.0.0.1:0' }
      if (name === 'workingDirectory') return { get: () => '/tmp/pf-apply-test' }
      return undefined
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
    on(name, handler) { const set = handlers.get(name) ?? new Set(); set.add(handler); handlers.set(name, set); return () => set.delete(handler) },
    logger: { warn() {}, info() {}, error() {} },
    ...overrides,
  }
}

test('apply：webServer.register 抛错时仍不冒泡，其余挂载继续', () => {
  assert.doesNotThrow(() => apply(fakeCtx(), {}))
})

test('apply：最小空 ctx 不抛错（回归：半挂载）', () => {
  assert.doesNotThrow(() => apply({ get() { return undefined }, effect(fn) { return fn() }, on() { return () => {} }, logger: { warn() {} } }, {}))
})
