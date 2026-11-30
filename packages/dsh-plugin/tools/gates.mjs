// project-flow — the `flow_gate` tool definition.
//
// Moved verbatim out of index.js (buildToolDefinitions) so the shared
// `project-flow` plugin and the `@local/project-flow/gates` sub-plugin register
// the same object. Only the mount context and its root resolver arrive through
// `deps`; every rule (store probe, core accessor, field whitelists, caps) is
// imported from the single shared implementation.

import { pickInteger } from '../../core/entry/state.mjs'
import { contract as backendContract, gates as gateApi } from '../../core/entry/backend.mjs'
// 规则文件防篡改（裁定 1）走 core 的公开面 entry/records.mjs；主会话判定复用 host 的会话口径。
import { checkRules as checkRuleFiles, recordRuleChange as recordRuleFiles } from '../../core/entry/records.mjs'
import { rootSessionVerdict } from '../host/session.mjs'
import {
  assertOnlyFields,
  GATE_ACTION_FIELDS,
  GATE_ADD_FIELDS,
  GATE_UPDATE_FIELDS,
  hasStore,
  pickFields,
  requireId,
  requireStore,
  ROOT_PROPERTY,
  toolOutput,
} from '../plugin/shared.mjs'

/**
 * `add`/`update` 的**选项**（不是门禁记录字段）：透传给 core 的
 * `options.allowUnknownExpect`。它不进 `pickFields`，因此不会写成
 * `gate.allowUnknownExpect`（per-step 标记由 core 归一）。
 */
const ALLOW_UNKNOWN_EXPECT = 'allowUnknownExpect'

/**
 * `run` 的运行期参数：都不写回门禁记录（scope/step 只决定这一次跑哪些步骤，
 * phase 是批量选择的入口）。值域与 core 一致，见 lib/gates/records.mjs 的
 * runGate（scope）与 runGatesByPhase（phase）。
 */
const RUN_EXTRA_FIELDS = ['scope', 'step', 'phase']
const GATE_PHASES = Object.freeze(['commit', 'release', 'manual'])
/** `rules` 的参数面：mode 决定读写哪条路径，record 额外要 reason（+可选 paths）。 */
const RULES_FIELDS = ['mode', 'reason', 'paths']
/** 规则留痕是写类动作：只服务主会话，不放宽到子会话（与 decision.update 同一守卫）。 */
const RULES_MAIN_SESSION_ONLY =
  'flow_gate rules only serves main sessions: a delegated child cannot leave a rule-change trail. Report the needed change in your final message and let the parent (main) session run flow_gate rules record; if you believe this is a main session, the host header is wrong (origin=subagent or delegationDepth>0).'

function acceptedFields(action) {
  const fields = GATE_ACTION_FIELDS[action] ?? []
  if (action === 'add' || action === 'update') return [...fields, ALLOW_UNKNOWN_EXPECT]
  if (action === 'run') return [...fields, ...RUN_EXTRA_FIELDS]
  if (action === 'rules') return [...fields, ...RULES_FIELDS]
  return fields
}

/**
 * The moved literal is written against `toolRoot(ctx, args, exec)` and uses `ctx`
 * verbatim, so a mount hands it exactly those two: the scoped context and the
 * root resolver bound to that context.
 *
 * @param {{ctx: unknown, toolRoot: (ctx: unknown, args: unknown, exec: unknown) => string}} deps
 */
export function buildDefinition(deps) {
  const { ctx, toolRoot } = deps
  return {
    name: 'flow_gate',
    description:
      'List, inspect, add, update, enable/disable, remove, run or read logs of project-flow gates (ordered shell steps with expect rules). All actions except list require a .agents/flow store. `run` executes the steps in the project root; by default it keeps running the remaining steps after a failure (segmented), and `failFast` restores first-failure stop. `run` also takes `step` (one step id), `scope` (changed|full test selection) and `phase` (run every enabled gate of that phase instead of one id). `enable`/`disable` only flip the gate\'s enabled flag. `rules` verifies (mode:verify) or trails and advances (mode:record, with reason and optional paths) the tamper-protected rule files; it is a main-session action.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'show', 'add', 'update', 'enable', 'disable', 'remove', 'run', 'logs', 'rules'],
        },
        root: ROOT_PROPERTY,
        id: { type: 'string', description: 'Gate id, e.g. precommit.' },
        title: { type: 'string' },
        phase: {
          type: 'string',
          enum: ['commit', 'release', 'manual'],
          description:
            'add/update: gate phase. run: run every enabled gate of this phase instead of one id (mutually exclusive with id).',
        },
        scope: {
          type: 'string',
          enum: ['changed', 'full'],
          description:
            'run only: test selection for the heavy tests step (default changed = only the tests touching changed files; full runs the whole suite). Matches CLI gate run --scope.',
        },
        step: {
          type: 'string',
          description:
            'run only: run just this step id and record the others as skipped (not-selected). An unknown id is rejected by core.',
        },
        mode: {
          type: 'string',
          enum: ['record', 'verify'],
          description:
            'rules only: record = leave a trail for the changed rule files and advance the baseline (needs reason, optional paths); verify = check the controlled rule files against the baseline (no other argument).',
        },
        reason: {
          type: 'string',
          description:
            'rules record: why the rule files changed (at least 4 characters; must stand on its own, not "changed rules").',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'rules record: advance the baseline only for these controlled files; omitted = every controlled file.',
        },
        enabled: { type: 'boolean' },
        kind: {
          type: 'string',
          enum: ['structure', 'behavior'],
          description:
            'add/update: gate classification. structure gates may mount at layer|module|feature|aspect; behavior gates only at feature. Default behavior.',
        },
        mount: {
          type: 'object',
          description:
            'add/update: mount point {level, target?}. level is layer|module|feature|aspect (default feature); target is required for module/aspect and must match ^[a-z0-9][a-z0-9-]{1,40}$.',
          properties: {
            level: { type: 'string', enum: ['layer', 'module', 'feature', 'aspect'] },
            target: { type: 'string' },
          },
          additionalProperties: false,
        },
        failFast: {
          type: 'boolean',
          description:
            'add/update: persist the gate-level strategy (default false = segmented: after a failing step the remaining steps still run). run: override for this run only.',
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              run: { type: 'string', description: 'Shell command, executed with the project root as cwd.' },
              expect: {
                type: 'string',
                description: 'exit N (default exit 0) or contains: TEXT. An unrecognized form is rejected at definition time unless allowUnknownExpect is true.',
              },
              timeoutSeconds: { type: 'integer', description: 'Per-step timeout in seconds (default 600).' },
            },
            required: ['run'],
            additionalProperties: false,
          },
        },
        allowUnknownExpect: {
          type: 'boolean',
          description:
            'add/update only: deliberately accept an unrecognized step expect instead of rejecting the definition (persisted as step.allowUnknownExpect; run then treats it as exit 0 and keeps a warning). Default false = reject at definition time.',
        },
        limit: { type: 'integer', description: 'Maximum run records to return (default 5, capped at 50).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: toolOutput('flow_gate'),
    isConcurrencySafe: false,
    async execute(args, exec) {
      const root = toolRoot(ctx, args, exec)
      const action = args.action
      assertOnlyFields('flow_gate', action, args, acceptedFields(action))
      const allowUnknownExpect = args.allowUnknownExpect === true
      if (action === 'list' && hasStore(root) === false) {

        return {
          root,
          store: false,
          gates: [],
          note: 'gate definitions live in the .agents/flow store; run: node packages/cli/bin/flow.mjs init',
        }
      }
      requireStore(root)
      const { contract } = backendContract.loadContract(root)
      if (action === 'list') {
        const gates = gateApi.listGates(root, contract).map((gate) => {
          const runs = gateApi.listGateRuns(root, contract, gate.id, 1)
          return { ...gate, lastRun: runs.length > 0 ? runs[0] : null }
        })
        return { root, store: true, gates }
      }
      if (action === 'show') {
        const id = requireId('flow_gate', action, args.id)
        const runs = gateApi.listGateRuns(root, contract, id, 1)
        return { root, gate: gateApi.getGate(root, contract, id), lastRun: runs.length > 0 ? runs[0] : null }
      }
      if (action === 'add') {
        if (typeof args.id !== 'string' || args.id.trim() === '') {
          throw new Error('invalid: flow_gate add requires id (the gate slug)')
        }
        const input = pickFields(args, GATE_ADD_FIELDS)
        return { root, gate: gateApi.addGate(root, contract, input, { allowUnknownExpect }) }
      }
      if (action === 'update') {
        const id = requireId('flow_gate', action, args.id)
        const patch = pickFields(args, GATE_UPDATE_FIELDS)
        if (Object.keys(patch).length === 0) throw new Error('flow_gate update requires at least one field to change')
        return { root, gate: gateApi.updateGate(root, contract, id, patch, { allowUnknownExpect }) }
      }
      if (action === 'enable' || action === 'disable') {
        const id = requireId('flow_gate', action, args.id)
        // 只翻 enabled 布尔：与 CLI `flow gate enable|disable <id>` 走同一个
        // updateGate 单字段补丁，不碰步骤与分类。
        return { root, gate: gateApi.updateGate(root, contract, id, { enabled: action === 'enable' }) }
      }
      if (action === 'remove') {
        const id = requireId('flow_gate', action, args.id)
        return { root, ...gateApi.removeGate(root, contract, id) }
      }
      if (action === 'run') {
        // failFast 只覆盖**这一次**运行，不回写门禁记录（记录里的策略由 add/update 决定）；
        // scope（changed|full）与 step 同理，只选择本次跑哪些步骤。
        const options = {}
        if (typeof args.failFast === 'boolean') options.failFast = args.failFast
        if (args.scope !== undefined) {
          if (args.scope !== 'changed' && args.scope !== 'full') {
            throw new Error('invalid: flow_gate run scope accepts changed | full')
          }
          options.scope = args.scope
        }
        if (args.step !== undefined) {
          const step = typeof args.step === 'string' ? args.step.trim() : ''
          if (step === '') throw new Error('invalid: flow_gate run step must be a step id')
          options.onlySteps = [step]
        }
        if (args.phase !== undefined) {
          if (args.id !== undefined) {
            throw new Error('invalid: flow_gate run takes either id or phase, not both')
          }
          if (typeof args.phase !== 'string' || GATE_PHASES.includes(args.phase) === false) {
            throw new Error('invalid: flow_gate run phase must be one of ' + GATE_PHASES.join(', '))
          }
          return { root, summary: await gateApi.runGatesByPhase(root, contract, args.phase, options) }
        }
        const id = requireId('flow_gate', action, args.id)
        return { root, run: await gateApi.runGate(root, contract, id, options) }
      }
      if (action === 'logs') {
        const id = requireId('flow_gate', action, args.id)
        const limit = pickInteger(args.limit, 5, 1, 50)
        return { root, gate: id, runs: gateApi.listGateRuns(root, contract, id, limit) }
      }
      if (action === 'rules') {
        // 规则文件防篡改（裁定 1）：verify 只读、record 留痕并推进基线。两者都是
        // 写类口径的动作，只服务主会话（与 flow_decision update 同一守卫位置）。
        if (rootSessionVerdict(ctx, exec.agent) === false) throw new Error(RULES_MAIN_SESSION_ONLY)
        const mode = args.mode
        if (mode !== 'record' && mode !== 'verify') {
          throw new Error('invalid: flow_gate rules requires mode: record | verify')
        }
        if (mode === 'record') {
          const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
          if (reason === '') {
            throw new Error('invalid: flow_gate rules record requires reason (at least 4 characters)')
          }
          const options = { reason }
          if (Array.isArray(args.paths) && args.paths.length > 0) options.paths = args.paths
          return { root, mode, ...recordRuleFiles(root, contract, options) }
        }
        return { root, mode, ...checkRuleFiles(root, contract) }
      }
      throw new Error(`unknown flow_gate action: ${String(action)}`)
    },
  }
}
