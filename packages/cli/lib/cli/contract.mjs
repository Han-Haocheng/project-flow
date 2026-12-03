// CLI --json 契约的单一真源（T-20261112161101 · 重构⑤）
//
// 为什么需要这个文件
// ------------------
// 用户定的边界是「前端通过 CLI 调用后端」。于是 flow <cmd> --json 的输出就是
// 前后端之间**唯一的**接口。没有冻结的契约，每个前端平台都会各自揣摩字段，
// 结果就是「文档写 A、实现是 B」那类缺陷在 N 个平台上各复发一次。
//
// 本文件只做三件事，不读写台账、不依赖任何第三方库：
//   1. 冻结**信封**：{schemaVersion, ok, data|error, warnings}；
//   2. 登记**每条命令 data 的形状**（records 复用，命令只登记顶层的组合）；
//   3. 提供一个**极小校验器**，让契约测试能对真实 CLI 输出做严格校验
//      （未登记字段即失败 —— 这是「字段增删必须同步改测试」的机械保证）。
//
// 谁在用
// ------
//   - packages/cli/bin/flow.mjs：经 lib/cli/shared.mjs 的 emitJson 统一补 schemaVersion；
//   - test/cli-json-contract.test.mjs：逐命令跑真实 CLI 并校验形状；
//   - 前端（dsh-web / dsh-tui / 其他平台适配层）：可直接 import 本文件拿
//     contractDocument() 的机器可读描述，或用 validateInvocation 做自检。
//
// 兼容性纪律
// ----------
//   - --json 只服务机器，形状**永不**为了好看而改；人类输出随便美化。
//   - 增字段 = 兼容（旧前端忽略未知字段），但**必须**同步这里 + docs/cli-contract.md，
//     否则契约测试红。
//   - 删字段 / 改名 / 改类型 = 破坏性变更，必须提 CLI_CONTRACT_VERSION。
//   - schema:1 的历史记录（experiment / task）只读，前端必须先看记录自己的
//     schema 字段再按对应形状解读；本文件的记录形状描述 schema 2 / 现行记录。

/** --json 信封与 data 形状的契约版本。破坏性变更必须 +1。 */
export const CLI_CONTRACT_VERSION = 1

/** 通用退出码（CONTRACT §5.2）。键是退出码，值是含义。 */
export const CLI_EXIT_CODES = Object.freeze({
  0: '成功（gate run 的门禁失败也算命令成功，用 data.ok 表达）',
  1: '用法错误（未知命令/参数、缺必填参数、未初始化、rm 缺 --yes、check-failed）',
  2: '校验失败（invalid / conflict）',
  3: '未找到（not-found / terminal）',
  4: 'IO 或环境错误',
})

/** flow check 族的退出码（同一组数字，语义按检查归一，CONTRACT §6.2）。 */
export const CHECK_EXIT_CODES = Object.freeze({
  0: '检查通过',
  1: '检查失败（check-failed）',
  2: '用法或配置错误',
  3: '脚本/解释器缺失（check-missing）或未找到',
  4: '启动/IO 失败（含超时）',
})

/** error.code -> 退出码（packages/cli/bin/flow.mjs 的 EXIT_BY_CODE 的契约投影）。 */
export const EXIT_CODE_BY_ERROR_CODE = Object.freeze({
  usage: 1,
  invalid: 2,
  conflict: 2,
  'not-found': 3,
  io: 4,
  'check-failed': 1,
  terminal: 3,
})

/** flow check 族的 error.code -> 退出码（覆盖上面的 usage/check-failed 等）。 */
export const CHECK_EXIT_CODE_BY_ERROR_CODE = Object.freeze({
  usage: 2,
  'check-failed': 1,
  'check-missing': 3,
  'check-io': 4,
  'not-found': 3,
  io: 4,
})

// ---------------------------------------------------------------- 形状 DSL
//
// 形状是**纯数据**（可 JSON.stringify），所以 contractDocument() 能直接序列化
// 给非 JS 的前端平台。kind 的取值：
//   any | string | number | integer | boolean | null | array | object | ref | union
// 额外键：
//   enum      值必须落在给定字面量里（string/number 用）
//   nullable  === true 时允许 null（等价 union(shape, null) 的简写）
//   required  必填字段名（object）
//   open      === true 时允许未登记字段（object）；只用于 core 自有载荷
//   fields    字段名 -> 形状（object）
//   items     元素形状（array）
//   name      记录形状名（ref）
//   of        分支（union）
//   note      人类可读说明（校验器忽略）

const ANY = Object.freeze({ kind: 'any', note: '契约明确允许任意 JSON（逃生口，需登记）' })

function str(options = {}) {
  return { kind: 'string', ...options }
}
function int(options = {}) {
  return { kind: 'integer', ...options }
}
function bool(options = {}) {
  return { kind: 'boolean', ...options }
}
function arr(items, options = {}) {
  return { kind: 'array', items, ...options }
}
/**
 * 对象形状。字段默认必填；options.optional 列出可选字段；
 * options.open === true 时允许未登记字段（只给 core 自有载荷用，并在 note 里写明）。
 */
function obj(fields, options = {}) {
  const optional = Array.isArray(options.optional) ? options.optional : []
  // 显式 required 优先（组合形状时用：把记录的可选字段继续留在可选里）；
  // 否则默认「除了 optional 列表里的都必填」。
  const required = Array.isArray(options.required)
    ? options.required
    : Object.keys(fields).filter((name) => optional.includes(name) === false)
  const shape = { kind: 'object', fields, required }
  if (options.open === true) shape.open = true
  if (typeof options.note === 'string') shape.note = options.note
  return shape
}
function ref(name) {
  return { kind: 'ref', name }
}
function union(...of) {
  return { kind: 'union', of }
}
function maybe(shape) {
  return { kind: 'union', of: [shape, { kind: 'null' }] }
}
function enumOf(values, options = {}) {
  const kind = values.every((value) => Number.isInteger(value)) ? 'integer' : 'string'
  return { kind, enum: values, ...options }
}
function strArr(options = {}) {
  return arr(str(), options)
}

const TASK_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'chore', 'build', 'ci']
const TASK_STATUS = ['draft', 'active', 'done', 'archived', 'cancelled']
const STAGES = [
  'created',
  'queued-analysis',
  'analyzing',
  'queued-implementation',
  'implementing',
  'queued-review',
  'reviewing',
  'done',
  'archived',
  'cancelled',
]
const EXPERIMENT_STATUS = ['open', 'confirmed', 'refuted', 'abandoned', 'inconclusive', 'pivoted']
const HEARTBEAT_STATUS = ['working', 'idle', 'waiting', 'done', 'missed']
const LIVENESS = ['live', 'stale', 'dead', 'foreign', 'unknown']
const DECISION_STATUS = ['open', 'answered', 'withdrawn', 'superseded']
const DECISION_KIND = ['choice', 'approval', 'input']
const GATE_PHASE = ['commit', 'release', 'manual']

/** 九个阶段各一个计数（status block 与 heartbeat 的 counts）。 */
const STAGE_COUNTS = (() => {
  const fields = {}
  for (const stage of STAGES) fields[stage] = int()
  return obj(fields)
})()

// ---------------------------------------------------------------- 记录形状

/** 实验记录（schema 2，CONTRACT §3.1）。schema:1 只读遗留记录不按此形状解读。 */
const EXPERIMENT = obj({
  schema: int(),
  id: str(),
  title: str(),
  hypothesis: str(),
  direction: str(),
  expected: str(),
  primaryMetric: str(),
  falsify: str(),
  stopLoss: str(),
  guardrails: strArr(),
  windowDays: int(),
  factor: str(),
  parent: maybe(str()),
  scale: str(),
  status: enumOf(EXPERIMENT_STATUS),
  measured: str(),
  metrics: obj({}, { open: true, note: '自由指标表：键名由实验决定' }),
  commits: strArr(),
  notes: str(),
  learned: str(),
  cleanup: obj({ flags: strArr(), code: strArr(), data: strArr() }),
  cleanupAt: maybe(str()),
  productizedAt: maybe(str()),
  productizeGate: maybe(obj({ id: str(), runAt: str(), log: str() })),
  created_at: str(),
  updated_at: str(),
})

/** 交接产物指针（CONTRACT §3.2）：只存指针与摘要，正文在 .agents/reports/。 */
const ARTIFACT = obj({
  role: enumOf(['analyzer', 'implementer', 'reviewer']),
  stage: enumOf(STAGES),
  summary: str(),
  path: str(),
  sha256: str(),
  agent: str(),
  at: str(),
})

/** 派工工单（T-20261113155234）：任务顶层 dispatch 的单条投影。 */
const DISPATCH_ORDER = obj({
  task: str(),
  taskId: str(),
  id: str(),
  createdAt: str(),
  expiresAt: str(),
  requester: str(),
  agent: str(),
  role: enumOf(['analyzer', 'implementer', 'reviewer']),
  round: int(),
  attempt: int(),
  status: enumOf(['pending', 'acked', 'ok', 'failed', 'expired']),
  orphan: bool(),
  stale: bool(),
  restartExpired: bool(),
  claim: maybe(
    obj({
      agent: str(),
      session: str(),
      at: str(),
      closedAt: maybe(str()),
      outcome: maybe(str()),
    }),
  ),
  ackedAt: maybe(str()),
  closedAt: maybe(str()),
  outcome: maybe(enumOf(['ok', 'failed', 'expired'])),
  reason: maybe(str()),
}, { optional: ['ackedAt', 'closedAt', 'outcome', 'reason'] })

/** 任务记录（CONTRACT §3.2）。type/stage 可为缺省（legacy 记录与刚创建的 draft）。 */
/** 配置读写（T-20261114105732）：get 的存储值 / set 的 diff+审计 / explain 的生效来源。 */
const CONFIG_WRITE_RESULT = obj({
  key: str(),
  before: maybe(bool()),
  after: maybe(bool()),
  revision: str(),
  audit: obj(
    {
      at: str(),
      actor: str(),
      key: str(),
      from: maybe(bool()),
      to: maybe(bool()),
      reason: maybe(str()),
    },
    { optional: ['reason'] },
  ),
})
const CONFIG_VALUE = obj({ key: str(), value: maybe(bool()), revision: maybe(str()) })
const CONFIG_EXPLAIN = obj({
  key: str(),
  value: bool(),
  source: enumOf(['project', 'legacy-config', 'settings', 'default']),
})

/** 单元模型（T-20261114212257）：语义锚点做 id，行范围是派生值。 */
const UNIT = obj({
  id: str(),
  file: str(),
  anchor: str(),
  range: obj({ from: int(), to: int() }),
  module: maybe(str()),
  aspects: strArr(),
})
const UNIT_VERIFY = obj({ ok: bool(), units: int(), files: int(), written: maybe(str()) })

/** 工具调用 trace 汇总（T-20261115111549）。 */
const SIMPLE_CARD = obj(
  {
    id: str(), title: str(), created: str(), goal: str(), acceptance: str(), evidence: str(), sha: str(), merged_at: str(), branch: str(), worktree: str(),
    file: maybe(str()), before: maybe(str()), state: maybe(enumOf(['active', 'pending-merge', 'done'])),
    /* T-20261116-card-schema：simple 卡与 full 同名字段（front matter 里是 JSON 字符串）。 */
    scope: maybe(str()), analysis: maybe(str()), review: maybe(str()),
  },
  { optional: ['file', 'before', 'state', 'scope', 'analysis', 'review'] },
)
const MODE_STATUS = obj({
  mode: enumOf(['uninitialized', 'simple', 'multi']),
  source: str(),
  reason: str(),
  capabilities: obj({ canWrite: bool(), canGate: bool(), canDispatch: bool(), toolSurface: enumOf(['minimal', 'simple', 'full']) }),
})
const MODE_SET = obj(Object.assign({}, MODE_STATUS.fields, { changed: bool(), previous: str() }), { required: Object.keys(MODE_STATUS.fields).concat(['changed', 'previous']) })
const SIMPLE_MODE = union(MODE_STATUS, MODE_SET, obj({ mode: enumOf(['simple', 'full']) }), obj({ skipped: str(), mode: str(), message: str() }))
const TRACE_STAT = obj({ key: str(), count: int(), failed: int(), failureRate: { kind: 'number' } })
const TRACE_SUMMARY = obj({ total: int(), tools: arr(TRACE_STAT), agents: arr(TRACE_STAT) })
/* G3（T-20261202171525）：`flow trace record` 的回执。行本身（at/tool/agent/session/args/
   status/durationMs/errorCode?）落在 .agents/flow/tool-trace.jsonl，回执只回报写没写成、
   写到哪一行事实——`recorded:false` 只在 FLOW_TOOL_TRACE=0 时出现（并带 warning）。 */
const TRACE_RECORD = obj(
  {
    recorded: bool(),
    path: str(),
    at: str(),
    tool: str(),
    status: enumOf(['ok', 'error']),
    session: str(),
    agent: str(),
    durationMs: maybe(int()),
    errorCode: str(),
  },
  { optional: ['errorCode'], note: 'durationMs 缺省为 null；errorCode 只在 status=error 时出现' },
)
const UNIT_ADD = obj({
  unit: ref('unit'),
  aspects: obj({
    covered: strArr(),
    inherited: strArr(),
    verdict: enumOf(['inherited', 'declared', 'unassigned']),
    note: str(),
  }),
  semantics: maybe(str()),
})

/**
 * 任务 `source` 的两种合法形状（T-20261128085512）。
 *
 * ① 捕获来源：kind/key/at 三元组，core 可追加键（open）；
 * ② 建卡 git 绑定：只有 `line = {branch, base}`（`flow task add --branch` 与
 *    `flow worktree adopt` 写的就是它）。
 *
 * 两种形状都是 create-only 事实；校验器把「给了捕获三元组」与「只有 line」分开，
 * 拒绝两者皆无的空 source。
 */
const TASK_SOURCE = union(
  obj({ kind: str(), key: maybe(str()), at: str() }, { open: true, note: '捕获来源：core 可追加键' }),
  obj({ line: obj({ branch: str(), base: str() }) }, { open: true, note: '建卡 git 绑定：只有 line 的 source 形状' }),
)

const TASK = obj(
  {
    schema: int(),
    id: str(),
    title: str(),
    type: maybe(enumOf(TASK_TYPES)),
    stage: maybe(enumOf(STAGES)),
    status: enumOf(TASK_STATUS),
    parent: maybe(str()),
    owner: str(),
    scope: obj({ read: strArr(), write: strArr(), deny: strArr(), allow: strArr(), reason: str() }),
    analysis: arr(obj({ author: str(), at: str(), text: str() })),
    review: arr(obj({ author: str(), role: enumOf(['reviewer']), verdict: enumOf(['accept', 'reject', 'request-rebase']), at: str(), text: str() })),
    acceptance: arr(union(str(), obj({}, { open: true, note: 'legacy 验收条目：形状自由' }))),
    checkpoints: arr(ANY),
    commits: strArr(),
    notes: str(),
    created_at: str(),
    updated_at: str(),
    /* G1（T-20261202161503）：读时投影的并发签名，不是记录字段（不落盘）。 */
    revision: maybe(str()),
    done_at: maybe(str()),
    archived_at: maybe(str()),
    experiment: maybe(str()),
    team: maybe(
      obj({
        taskId: str(),
        revision: int(),
        owner: maybe(str()),
        syncedAt: str(),
      }),
    ),
    /* 远程 issue 链接（M1 / T-20261129191458）：任务真源在远程时的编号与同步态。
       两者都只在拿到编号后由 core 写入，老记录缺省。 */
    /* M1 远程链接 + M4 投影（T-20261202131547）：`issue` 是显式化的 issue 编号；`pr` 是
       关联 PR 的投影——**merged 只认 mergedAt**，绝不按 state 推断（state=closed 的 PR 可能没合并）。 */
    remote: maybe(
      obj(
        {
          provider: str(), owner: str(), repo: str(), number: int(),
          issue: maybe(int()),
          pr: maybe(
            obj(
              { number: int(), state: str(), checksConclusion: str(), mergedAt: maybe(str()) },
              { optional: ['state', 'checksConclusion', 'mergedAt'], note: 'M4：关联 PR 投影；合并由 mergedAt 判定' },
            ),
          ),
        },
        { optional: ['issue', 'pr'] },
      ),
    ),
    // M3（T-20261201233719）：local-only = 有绑定但本次显式 --local 降级为纯本地卡。
    // M4（T-20261202131547）：closed = 薄卡已收口（薄卡没有 stage，收口事实记在同步态）。
    syncState: maybe(enumOf(['pending', 'linked', 'failed', 'local-only', 'closed'])),
    /* M4：审查方式（人显式声明，缺省 remote）与最近一次同步事实快照——派生阶段的唯一输入。
       manualReview 是 PR 评论标记最后一条的投影（verdict=pass|fail）。 */
    reviewMode: maybe(enumOf(['remote', 'manual', 'both'])),
    lastKnown: maybe(
      obj(
        {
          issueState: str(), prState: str(), mergedAt: maybe(str()), syncedAt: str(),
          hasAnalysisComment: bool(), checksConclusion: str(),
          manualReview: maybe(obj({ verdict: enumOf(['pass', 'fail']), at: str() })),
        },
        {
          optional: ['issueState', 'prState', 'mergedAt', 'syncedAt', 'hasAnalysisComment', 'checksConclusion', 'manualReview'],
          note: 'M4：远端事实快照（未同步时缺省）',
        },
      ),
    ),
    // M3：薄卡的「title/type 是 issue 投影」标记（create-only；内容真源在 issue）。
    projectedFrom: maybe(enumOf(['remote'])),
    source: maybe(TASK_SOURCE),
    veto: maybe(obj({ by: str(), reason: str(), at: str() })),
    decision: maybe(str()),
    /* 派工回执投影（T-20261113163323）：`flow task list` 给有 open claim 的行补这个
       字段（show/update 不投影）；orphan = 回执带 session 且该会话判死不活。 */
    artifacts: maybe(arr(ref('artifact'))),
    /* 撤销/合并（T-20261113163505）：cancelled 的原因与时间；mergedInto 预留合并去向。 */
    mount: maybe(obj({ kind: enumOf(['module', 'aspect']), id: str() })),
    dispatch: maybe(
      obj(
        {
          id: str(),
          createdAt: str(),
          expiresAt: str(),
          requester: str(),
          agent: str(),
          role: enumOf(['analyzer', 'implementer', 'reviewer']),
          round: maybe(int()),
          attempt: int(),
          ackedAt: maybe(str()),
          closedAt: maybe(str()),
          outcome: maybe(enumOf(['ok', 'failed', 'expired'])),
          reason: maybe(str()),
        },
        {
          optional: ['round', 'ackedAt', 'closedAt', 'outcome', 'reason'],
          note: '每卡最多 1 条未关闭工单；round 缺省按 1；attempt 1..3（只约束同一轮重试）',
        },
      ),
    ),
    openDecisions: maybe(strArr()),
    cancelReason: maybe(str()),
    cancelled_at: maybe(str()),
    mergedInto: maybe(str()),
    claim: maybe(
      obj({
        kind: enumOf(['claim', 'dispatch']),
        role: str(),
        agent: str(),
        session: maybe(str()),
        at: str(),
        orphan: bool(),
      }),
    ),
    verification: maybe(
      obj({
        ok: bool(),
        at: str(),
        stage: maybe(enumOf(STAGES)),
        signature: str(),
        steps: arr(
          obj(
            {
              index: int(),
              kind: enumOf(['cmd', 'gate']),
              target: str(),
              ok: bool(),
              exit: maybe(int()),
              durationMs: int(),
              tail: str(),
            },
            { optional: ['tail'], note: 'tail 只在有子进程输出时出现（只保留尾部）' },
          ),
        ),
      }),
    ),
  },
  {
    optional: [
      'type',
      'stage',
      'done_at',
      'archived_at',
      'experiment',
      'team',
      'source',
      'veto',
      'decision',
      'verification',
      'claim',
      'artifacts',
      'mount',
      'dispatch',
      'cancelReason',
      'cancelled_at',
      'mergedInto',
      'openDecisions',
      'remote',
      'syncState',
      'projectedFrom',
      'revision',
      'reviewMode',
      'lastKnown',
    ],
  },
)

/** 门禁步骤定义（CONTRACT §3.3）。 */
const GATE_STEP = obj(
  { id: str(), run: str(), expect: str(), timeoutSeconds: int(), kind: maybe(enumOf(['structure', 'behavior'])) },
  { optional: ['kind'], note: 'kind 是步骤级分类覆盖；缺省跟随门禁自身的 kind' },
)

/** 一次门禁运行记录（CONTRACT §3.4）。tail 是子进程输出尾部，无输出时为空串。 */
const GATE_SEGMENT = obj({
  kind: enumOf(['structure', 'behavior']),
  total: int(),
  passed: int(),
  failed: int(),
  ok: bool(),
  steps: strArr(),
})

const GATE_RUN = obj(
  {
    gate: str(),
    title: str(),
    kind: maybe(enumOf(['structure', 'behavior'])),
    mount: maybe(obj({ level: enumOf(['layer', 'module', 'feature', 'aspect']), target: str() }, { optional: ['target'] })),
    failFast: maybe(bool()),
    started_at: str(),
    finished_at: str(),
    durationMs: int(),
    ok: bool(),
    segments: obj({ structure: GATE_SEGMENT, behavior: GATE_SEGMENT }),
    skippedSteps: maybe(arr(obj({ id: str(), reason: str() }))),
    slowestSteps: maybe(arr(obj({ id: str(), durationMs: int() }))),
    scope: maybe(enumOf(['changed', 'full', 'fast'])),
    docsOnly: maybe(bool()),
    steps: arr(
      obj(
        {
          id: str(),
          run: str(),
          expect: str(),
          kind: maybe(enumOf(['structure', 'behavior'])),
          exit: maybe(int()),
          ok: bool(),
          durationMs: int(),
          tail: str(),
          skipped: maybe(bool()),
          reason: maybe(str()),
          timeoutHint: maybe(str()),
          status: maybe(enumOf(['pass', 'fail', 'skipped'])),
          exitCode: maybe(int()),
          logPath: maybe(str()),
          failedCases: maybe(int()),
        },
        {
          optional: ['tail', 'kind', 'skipped', 'reason', 'timeoutHint', 'status', 'exitCode', 'logPath', 'failedCases'],
          note: 'readStoreState 的 summarizeRun 省略 tail/kind；CLI 直接读运行记录时带上',
        },
      ),
    ),
  },
  {
    optional: [
      'kind', 'mount', 'failFast', 'segments',
      'skippedSteps', 'slowestSteps', 'scope', 'docsOnly',
    ],
  },
)

/** 门禁定义（CONTRACT §3.3）。lastRun 只在 gate list 的行里出现。 */
const GATE = obj(
  {
    schema: int(),
    id: str(),
    title: str(),
    phase: enumOf(GATE_PHASE),
    scope: enumOf(['global', 'project']),
    enabled: bool(),
    steps: arr(ref('gateStep')),
    created_at: str(),
    updated_at: str(),
    allowUnknownExpect: bool(),
    kind: maybe(enumOf(['structure', 'behavior'])),
    mount: maybe(obj({ level: enumOf(['layer', 'module', 'feature', 'aspect']), target: str() }, { optional: ['target'] })),
    failFast: maybe(bool()),
    description: maybe(str()),
    lastRun: maybe(ref('gateRun')),
  },
  { optional: ['allowUnknownExpect', 'kind', 'mount', 'failFast', 'description', 'lastRun'] },
)

/** 心跳记录（CONTRACT §3.5）。 */
const HEARTBEAT = obj(
  {
    schema: int(),
    session: str(),
    agent: str(),
    goal: str(),
    title: str(),
    task: maybe(str()),
    claims: strArr(),
    status: enumOf(HEARTBEAT_STATUS),
    turn: int(),
    last_action: str(),
    started_at: str(),
    updated_at: str(),
    ended_at: maybe(str()),
    host: str(),
    // 判活证据（T-20261112202457）：宿主写入 host/boot_id/pid/pid_start；
    // CLI 只保住已有证据、不覆盖（一次性进程不能把活会话写成死的）。
    boot_id: maybe(str()),
    pid: maybe(int()),
    pid_start: maybe(int()),
    branch: maybe(str()),
    worktree: maybe(str()),
    provenance: maybe(str()),
    stats: obj({ turns: int(), missed: int() }),
  },
  { optional: ['title', 'boot_id', 'pid', 'pid_start', 'branch', 'worktree', 'provenance'], note: 'title 只在 list 行里出现；证据字段、branch 与 provenance 只在有值时出现' },
)

/** heartbeat list 的一行：心跳记录 + 判活/文件元信息。 */
const HEARTBEAT_ITEM = obj({
  file: str(),
  session: str(),
  agent: str(),
  legacy: bool(),
  hidden: bool(),
  goal: str(),
  title: str(),
  task: maybe(str()),
  claims: strArr(),
  status: enumOf(HEARTBEAT_STATUS),
  last_action: str(),
  started_at: maybe(str()),
  updated_at: maybe(str()),
  ended_at: maybe(str()),
  ageSeconds: maybe(int()),
  stale: bool(),
  turn: maybe(int()),
  stats: maybe(obj({ turns: int(), missed: int() })),
  mtime: int(),
  liveness: enumOf(LIVENESS),
  reason: str(),
  livenessEvidence: maybe(str()),
  leaseExpiresAt: maybe(str()),
  branch: maybe(str()),
  worktree: maybe(str()),
  provenance: maybe(str()),
  pid: maybe(int()),
  taskStage: maybe(enumOf(STAGES)),
  taskStageZh: maybe(str()),
}, { optional: ['branch', 'worktree', 'pid', 'provenance'], note: 'branch/worktree/provenance 只在有值时出现；pid 旧记录为 null' })

/** 决策记录（CONTRACT §3.6）。 */
const DECISION = obj({
  schema: int(),
  id: str(),
  question: str(),
  kind: enumOf(DECISION_KIND),
  rationale: str(),
  options: arr(obj({ id: str(), label: str(), impact: str() })),
  recommendation: maybe(str()),
  default: maybe(str()),
  status: enumOf(DECISION_STATUS),
  blocks: strArr(),
  affects: strArr(),
  supersedes: maybe(str()),
  answer: maybe(obj({ choice: str(), note: str(), at: str(), by: str() })),
  answered_at: maybe(str()),
  withdraw: maybe(obj({ reason: str(), at: str(), by: str() })),
  superseded_by: maybe(str()),
  fingerprint: str(),
  asked_at: str(),
  created_at: str(),
  updated_at: str(),
  asked_session: maybe(str()),
  asked_turn: maybe(int()),
  // T-20261114161527：作用域与全局门禁引用（旧记录可缺省）。
  scope: maybe(enumOf(['task', 'global'])),
  gate: maybe(str()),
  gateHistory: maybe(arr(obj({ gate: str(), at: str(), by: maybe(str()) }))),
}, { optional: ['scope', 'gate', 'gateHistory'] })

/** heartbeat start/update 与 flow status 共用的项目状态块。 */
const STATUS_BLOCK = obj({
  stack: arr(
    obj({ id: str(), type: maybe(enumOf(TASK_TYPES)), stage: str(), stageZh: str(), title: str(), created_at: str() }),
  ),
  counts: STAGE_COUNTS,
  team: obj({ available: bool(), members: int(), tasks: int(), linked: int(), missing: int(), orphaned: int() }),
  capture: maybe(obj({}, { open: true, note: '捕获诊断摘要；无捕获服务时为 null' })),
  unfinished: int(),
  recentCaptured: arr(obj({ id: str(), title: str(), at: str(), stage: str(), stageZh: str() })),
})

/** aspect 锁投影（T-20261112183138 裁定 6）：占用的机器可判状态。 */
const ASPECT_LOCK = obj({
  aspect: str(),
  // 定义投影里带了 title 的版本会把它带进锁行（面板可直接显示）；当前
  // lib/aspect-lock.mjs 的 projectLock 不下发它（用 aspects[] 按 id 关联），
  // 所以登记为可选 —— 严格性仍在：它是 string，未登记键依旧报错。
  title: maybe(str()),
  files: strArr(),
  owner: obj({
    session: str(),
    pid: maybe(int()),
    host: str(),
    acquired_at: maybe(str()),
    renewed_at: maybe(str()),
    ttl_seconds: int(),
  }),
  waiters: arr(obj({}, { open: true, note: '排队者（core 自有载荷）' })),
  state: enumOf(['held', 'dead', 'foreign', 'expired']),
  releasable: bool(),
  reason: str(),
  evidence: str(),
  leaseExpiresAt: maybe(str()),
  ttlSeconds: int(),
  updated_at: maybe(str()),
}, { optional: ['title'] })

/** aspect 定义投影（来自 docs/module-domain.json 的 aspects，只读）。 */
const ASPECT_DEFINITION = obj({
  id: str(),
  title: maybe(str()),
  files: strArr(),
  ownerRole: maybe(str()),
})

/** 派工时 aspect 占用结果（T-20261112183138，工具面字段；裁定 6：pending 不阻断）。 */
const DISPATCH_ASPECT = obj({
  aspects: strArr(),
  acquired: strArr(),
  pending: arr(
    obj({ aspect: str(), holder: maybe(str()), waitedMs: maybe(int()) }, {
      note: 'holder 是占用方会话 id；waitedMs 是排队等待毫秒（无等待为 0）',
    }),
  ),
  skipped: maybe(enumOf(['no-session', 'no-aspect-overlap'])),
})

/** 记录形状表：供 ref 与 contractDocument() 解析。 */
export const RECORD_SHAPES = Object.freeze({
  ruleSource: obj({ file: str(), line: maybe(int()) }),
  consistencyRuleRef: obj({ id: str(), source: ref('ruleSource') }),
  consistencyRule: obj(
    {
      id: str(),
      source: ref('ruleSource'),
      strength: enumOf(['hard', 'warn', 'none']),
      effect: enumOf(['require', 'forbid', 'skip', 'permit']),
      objectKey: str(),
      subject: strArr(),
      premise: strArr(),
      statement: str(),
    },
    {},
  ),
  experiment: EXPERIMENT,
  task: TASK,
  artifact: ARTIFACT,
  dispatchOrder: DISPATCH_ORDER,
  unit: UNIT,
  gate: GATE,
  gateStep: GATE_STEP,
  gateRun: GATE_RUN,
  heartbeat: HEARTBEAT,
  heartbeatItem: HEARTBEAT_ITEM,
  decision: DECISION,
  statusBlock: STATUS_BLOCK,
  aspectLock: ASPECT_LOCK,
  aspectDefinition: ASPECT_DEFINITION,
  dispatchAspect: DISPATCH_ASPECT,
})

// ---------------------------------------------------------------- 命令 data 形状
//
// 键：单命令用命令名（init / status / ...），带子命令用 command.action。
// 这与 test/t-20261030-15-flag-spec.test.mjs 从 bin 源码解析出的 SPEC 一一对应。

const RUN_OUTPUT = obj({ check: str(), exitCode: maybe(int()), stdout: str(), stderr: str(), durationMs: int() })

const STATUS_DATA = obj(
  {
    root: str(),
    name: str(),
    initialized: bool(),
    contractSource: str(),
    schema: int(),
    store: str(),
    counts: obj({
      experiments: obj({
        total: int(),
        open: int(),
        confirmed: int(),
        refuted: int(),
        abandoned: int(),
        inconclusive: int(),
        pivoted: int(),
        unreadable: int(),
      }),
      tasks: obj({ total: int(), draft: int(), active: int(), done: int(), archived: int(), cancelled: int(), unreadable: int() }),
      gates: obj({ total: int(), enabled: int(), unreadable: int() }),
      description: obj({ files: int(), modules: int(), missingSemantics: int(), plans: int(), described: int() }),
    }),
    heartbeats: obj({
      root: str(),
      dir: str(),
      items: arr(ref('heartbeatItem')),
      counts: obj({ total: int(), active: int(), stale: int(), dead: int(), hidden: int() }),
      hiddenByVisibility: int(),
      livenessEvidence: maybe(str()),
      leaseSeconds: maybe(int()),
    }),
    // 未完成 saga intent（T-20261112183138-02 · concurrency 线）：多步写崩溃后的在途线索。
    // 读不到时整段省略（进 warnings），所以是可选字段。
    intents: obj(
      {
        open: int(),
        items: arr(
          obj({
            id: str(),
            kind: str(),
            target: obj({}, { open: true, note: 'intent 目标（core 自有载荷，如 {task: id}）' }),
            steps: strArr(),
            done: strArr(),
            missing: strArr(),
            updated_at: maybe(str()),
          }),
        ),
      },
      { note: 'open 是全部 open intent 数；items 只放前 10 条（按 updated_at 倒序）' },
    ),
    decisions: obj({
      items: arr(
        obj(
          {
            id: str(),
            question: str(),
            kind: enumOf(DECISION_KIND),
            status: enumOf(DECISION_STATUS),
            recommendation: maybe(str()),
            default: maybe(str()),
            blocks: strArr(),
            affects: strArr(),
            asked_at: str(),
            escalated: bool(),
            turnAge: maybe(int()),
            ageSeconds: int(),
          },
          { open: true, note: '决策投影：在记录字段之外追加判活字段' },
        ),
      ),
      counts: obj({
        open: int(),
        blocking: int(),
        escalated: int(),
        answered: int(),
        withdrawn: int(),
        superseded: int(),
        total: int(),
      }),
    }),
    recent: obj({
      experiments: arr(ref('experiment')),
      tasks: arr(ref('task')),
      gateRuns: arr(ref('gateRun')),
    }),
    /* 远程绑定投影（M3 / T-20261201233719）：绑定信息 + 已链接/本地计数（排除 archived/cancelled）。
       读失败或未初始化时整段省略（进 warnings）。 */
    remote: obj(
      {
        bound: bool(),
        provider: maybe(str()),
        owner: maybe(str()),
        repo: maybe(str()),
        labels: strArr(),
        boundAt: maybe(str()),
        origin: maybe(obj({ provider: str(), owner: str(), repo: str(), url: str() })),
        matchesOrigin: maybe(bool()),
        tasks: obj({ linked: int(), local: int(), excluded: int() }),
        error: maybe(str()),
      },
      {
        optional: ['provider', 'owner', 'repo', 'labels', 'boundAt', 'origin', 'matchesOrigin', 'error'],
        note: 'bound=false 时只有 bound 与 tasks；matchesOrigin=null 表示判不出（未绑定或 origin 读不到）',
      },
    ),
    status: ref('statusBlock'),
    health: obj(
      {
        level: enumOf(['ok', 'warn', 'error']),
        findings: arr(
          obj({ id: str(), level: enumOf(['ok', 'warn', 'error']), message: str(), hint: str() }, { optional: ['hint'] }),
        ),
        truncated: bool(),
      },
      { note: '只读健康聚合（T-20261113153750-02）；findings 上限 20，truncated 表示被截断；--no-health 或缺省时整段省略' },
    ),
  },
  { optional: ['status', 'health', 'remote'], note: 'status/health/remote 块只在项目已初始化时出现' },
)

const TASK_NEXT = obj({
  id: str(),
  title: str(),
  stage: str(),
  stageZh: str(),
  owner: str(),
  terminal: bool(),
  actor: str(),
  next: maybe(
    obj({
      stage: str(),
      stageZh: str(),
      actor: str(),
      back: bool(),
      action: str(),
      verify: maybe(str()),
      command: str(),
    }),
  ),
  alternatives: arr(
    obj(
      { stage: str(), stageZh: str(), actor: str(), back: bool(), action: str(), verify: maybe(str()), command: str() },
      { optional: ['verify'] },
    ),
  ),
  acceptance: obj({
    executable: int(),
    cmd: int(),
    gate: int(),
    passed: bool(),
    verified: bool(),
    fresh: bool(),
    at: maybe(str()),
    verifyCommand: maybe(str()),
  }),
})

const ACCEPTANCE_STEP = obj(
  {
    index: int(),
    kind: enumOf(['cmd', 'gate']),
    target: str(),
    ok: bool(),
    exit: maybe(int()),
    durationMs: int(),
    tail: str(),
    repair: str(),
    error: obj({ code: str(), message: str() }, { optional: [], open: false }),
  },
  {
    optional: ['error'],
    note: 'gate 步骤跑不起来（门禁缺失/被禁用）时带 error；tail 恒在（通过时为空串）',
  },
)

const TASK_VERIFY = obj(
  {
    id: str(),
    ok: bool(),
    executed: int(),
    passed: int(),
    failed: strArr(),
    steps: arr(ACCEPTANCE_STEP),
    verification: maybe(TASK.fields.verification),
    // 只有「没有可执行验收项」时才出现 skipped（静默成功比失败更危险，所以显式标记）。
    skipped: str(),
    // 执行路径的修复提示：全部通过时为 null。
    repair: maybe(str()),
  },
  { optional: ['skipped', 'repair'], note: '两种形状：没有可执行条目（skipped）与真的跑了验收（repair/verification）' },
)

const TASK_NORMALIZE = obj({
  fix: bool(),
  dryRun: bool(),
  ok: bool(),
  issues: arr(ANY),
  fixed: strArr(),
  counts: obj({ 'legacy-goal': int(), 'missing-type': int() }),
  remaining: maybe(obj({ 'legacy-goal': int(), 'missing-type': int() })),
  longTitles: arr(ANY),
  typeMap: maybe(str()),
})

const CHECK_LIST = obj({
  checks: arr(obj({ name: str(), interpreter: str(), script: str(), description: str(), args: str() })),
})

const CHECK_DECISIONS = obj({
  check: str(),
  exitCode: int(),
  stdout: str(),
  stderr: str(),
  durationMs: int(),
  open: int(),
  blocking: int(),
  failed: arr(obj({ id: str(), question: str(), blocks: strArr(), affects: strArr(), matched: strArr() })),
})

const CHECK_EXPERIMENTS = obj({
  check: str(),
  exitCode: int(),
  stdout: str(),
  stderr: str(),
  durationMs: int(),
  enabled: bool(),
  checked: int(),
  legacy: int(),
  failed: arr(obj({ id: str(), rule: str(), message: str() })),
  warnings: arr(obj({ id: str(), rule: str(), message: str() }, { open: true })),
})

const CHECK_TASKS = obj({
  check: str(),
  exitCode: int(),
  stdout: str(),
  stderr: str(),
  durationMs: int(),
  ok: bool(),
  counts: obj({ 'legacy-goal': int(), 'missing-type': int() }),
  issues: arr(
    obj({
      id: str(),
      kind: enumOf(['legacy-goal', 'missing-type']),
      title: maybe(str()),
      goal: maybe(str()),
      suggestion: str(),
    }),
  ),
  typeMap: maybe(str()),
})

const CHECK_DESCRIPTION = obj({
  check: str(),
  exitCode: int(),
  stdout: str(),
  stderr: str(),
  durationMs: int(),
  mode: str(),
  counts: obj({
    files: int(),
    modules: int(),
    missingSemantics: int(),
    plans: int(),
    described: int(),
    failed: int(),
    warnings: int(),
  }),
  failed: arr(
    obj(
      { kind: str(), path: str(), detail: str(), hint: str(), level: str(), module: str() },
      { optional: ['module'] },
    ),
  ),
  warnings: arr(obj({ kind: str(), path: str(), detail: str(), hint: str(), level: str() }, { open: true })),
})

/** `flow check issue-drift`（M2-lite / T-20261129212045）：只报告不改卡。 */
const CHECK_ISSUE_DRIFT = obj({
  check: str(),
  exitCode: int(),
  stdout: str(),
  stderr: str(),
  durationMs: int(),
  scanned: int(),
  drift: arr(obj({ id: str(), number: int(), field: enumOf(['state', 'title']), local: str(), remote: str() })),
  errors: arr(obj({ id: str(), number: int(), kind: str(), message: str() })),
})

/** `flow task done` 的远端校验回执（无 remote 时两键都省略：旧路径行为不变）。 */
const REMOTE_CHECK = obj(
  {
    issue: maybe(obj({ number: int(), state: str(), closed: bool() })),
    pr: maybe(obj({ number: int(), state: str(), merged: bool() })),
  },
  { optional: ['issue', 'pr'], note: 'task done 的远端校验回执；无 remote 时整体是空对象' },
)

const DESC_STATUS = obj({
  established: bool(),
  name: maybe(str()),
  semantics: str(),
  files: int(),
  modules: int(),
  missingSemantics: int(),
  plans: int(),
  described: int(),
  enabled: bool(),
  enforce: str(),
})

const DESC_BUILD = obj(
  {
    created: int(),
    updated: int(),
    unchanged: int(),
    pruned: int(),
    warnings: strArr(),
    // T-20261128131947：破坏性写（剪枝 / --reset-semantics）的前置回执。纯增可选键，schemaVersion 不变。
    backup: maybe(obj({ name: str(), path: str(), files: int(), bytes: int(), pruned: strArr() })),
    backupSkipped: maybe(bool()),
    semanticsPreserved: maybe(int()),
    semanticsReset: maybe(bool()),
  },
  { optional: ['backup', 'backupSkipped', 'semanticsPreserved', 'semanticsReset'] },
)

const DESC_FILE_RECORD = obj(
  {
    schema: int(),
    path: str(),
    language: maybe(str()),
    hash: str(),
    bytes: int(),
    lines: int(),
    semantics: str(),
    modules: arr(obj({}, { open: true, note: '模块条目（id/title/semantics/members）' })),
    imports: strArr(),
    moduleEdges: arr(obj({}, { open: true })),
    created_at: str(),
    updated_at: str(),
  },
  { open: true, note: '描述文件记录（CONTRACT §3.7，core 自有载荷）' },
)

const DESC_SHOW = union(
  obj({ counts: obj({ files: int(), modules: int() }), files: arr(obj({ path: str(), modules: int() })) }),
  // --path <文件> 命中时直接返回该文件记录（没有 record 外壳）。
  DESC_FILE_RECORD,
  obj({ path: str(), record: maybe(obj({}, { open: true, note: '描述文件记录（CONTRACT §3.7）' })) }),
  obj({ graph: maybe(str()) }),
)

const DESC_SET = union(
  obj({
    schema: int(),
    name: str(),
    semantics: str(),
    revision: str(),
    generated_at: str(),
    updated_at: str(),
    counts: obj({ files: int(), modules: int(), described: int(), missingSemantics: int() }),
  }),
  obj(
    { records: arr(obj({}, { open: true })), changed: bool() },
    { open: true, note: '描述文件补丁回执：records 是写入后的文件记录' },
  ),
)

const DESC_PLAN = union(
  obj(
    { plan: maybe(obj({}, { open: true, note: '描述计划记录（CONTRACT §3.7，core 自有载荷）' })), amended: bool() },
    { open: true, note: '计划提交/查询/--rebase 回执（--rebase 追加 rebased/note）' },
  ),
  obj(
    { files: arr(obj({}, { open: true })) },
    { open: true, note: '--template 打印的计划骨架（只打印，不写盘）' },
  ),
  obj(
    {
      plan: obj({}, { open: true }),
      amended: bool(),
      ok: bool(),
      accepted: bool(),
      synced: obj({ files: strArr(), modules: strArr() }),
      warnings: strArr(),
    },
    { open: true, note: '--accept-current 回执（implemented 计划以记录为准同步语义/模块）' },
  ),
)

const DESC_APPLY = obj({ plan: obj({}, { open: true }), applied: bool(), warnings: strArr() })

const DESC_RENDER = union(
  obj({ checked: maybe(bool()), markdown: str() }),
  obj({ checked: maybe(bool()), path: str(), bytes: int() }),
)

/** 每条命令的 --json data 形状。键与 bin 的 SPEC 一一对应。 */
const WORKTREE_VIEW = obj(
  {
    name: str(),
    branch: str(),
    path: str(),
    status: enumOf(['active', 'merged', 'removed']),
    base: str(),
    created_at: str(),
    card: maybe(str()),
    merged_at: maybe(str()),
    merge_commit: maybe(str()),
    removed_at: maybe(str()),
    /* T-20261202120340-02：目录缺失被回收时写入的审计原因（如 directory-missing）。 */
    reason: maybe(str()),
    present: maybe(bool()),
    ahead: maybe(int()),
    dirty: maybe(bool()),
    taskStatus: maybe(str()),
    reused: maybe(bool()),
    removed: maybe(bool()),
    branchDeleted: maybe(bool()),
    alreadyRemoved: maybe(bool()),
    gates: maybe(arr(obj({ label: str(), code: int(), detail: str(), skipped: maybe(bool()), ok: maybe(bool()) }, { optional: ['skipped', 'ok'] }))),
    // T-20261115195135-02：作用域线跨卡复用（cards[]）与「有未合流提交」标记。
    cards: maybe(arr(str())),
    unmerged: maybe(bool()),
    cardDone: maybe(bool()),
    /* T-20261128085512：`worktree adopt` 的幂等回执三键。 */
    adopted: maybe(bool()),
    alreadyRegistered: maybe(bool()),
    updated: maybe(bool()),
  },
  {
    optional: ['card', 'merged_at', 'merge_commit', 'removed_at', 'reason', 'present', 'ahead', 'dirty', 'taskStatus', 'reused', 'removed', 'branchDeleted', 'alreadyRemoved', 'gates', 'cards', 'unmerged', 'cardDone', 'adopted', 'alreadyRegistered', 'updated'],
  },
)

/** `flow worktree gc --dry-run|实跑`：待清理清单 + 清理结果 + 跳过原因。 */
const WORKTREE_GC = obj({
  dryRun: bool(),
  candidates: arr(
    obj({
      name: str(),
      status: enumOf(['active', 'merged', 'removed']),
      // 'merged'（已合流线）/ 'card-done'（卡全 done 的活线）/ 'directory-missing'（树已没、只收登记）
      // 分开列，不混进 stale（T-20261202120340-02）。
      reason: enumOf(['merged', 'card-done', 'directory-missing']),
      branch: str(),
      path: str(),
      ahead: int(),
      dirty: bool(),
      cards: arr(str()),
    }),
  ),
  cleaned: arr(
    obj(
      { name: str(), status: enumOf(['active', 'merged', 'removed']), removed: bool(), reason: maybe(str()) },
      { optional: ['reason'] },
    ),
  ),
  skipped: arr(obj({ name: str(), reason: str(), detail: maybe(str()) }, { optional: ['detail'] })),
})

export const DATA_SHAPES = Object.freeze({
  init: obj({ root: str(), created: strArr(), warnings: strArr(), seededGates: strArr(), mode: maybe(enumOf(['simple', 'multi'])) }, { optional: ['seededGates', 'mode'] }),
  status: STATUS_DATA,
  /* G6（T-20261202161503）：`flow contract --json` 的自描述载荷。
     records/commands/toolShapes 是形状表本身（值是已登记的形状，键由注册表决定，故为开放对象）；
     stages/roles 是阶段机与派工角色表的**运行时投影**，真源在 core/lib/stage.mjs 与
     core/lib/dispatch.mjs，本形状只冻结对外字段。 */
  contract: obj({
    schemaVersion: int(),
    surface: str(),
    exitCodes: obj({}, { open: true, note: '退出码 → 含义（键是数字字符串）' }),
    checkExitCodes: obj({}, { open: true, note: 'flow check 族的退出码 → 含义' }),
    errorCodeToExit: obj({}, { open: true, note: 'error.code → 退出码' }),
    checkErrorCodeToExit: obj({}, { open: true, note: 'flow check 族的 error.code → 退出码' }),
    envelope: obj({
      success: obj({ shape: strArr(), fields: obj({}, { open: true }) }),
      failure: obj({ shape: strArr(), fields: obj({}, { open: true }) }),
    }),
    records: obj({}, { open: true, note: '记录形状表（RECORD_SHAPES）' }),
    commands: obj({}, { open: true, note: '命令 data 形状表（DATA_SHAPES）' }),
    toolShapes: obj({}, { open: true, note: '工具面形状表（非 --json 信封）' }),
    stageIds: strArr(),
    stages: arr(
      obj({
        id: str(),
        zh: str(),
        actor: maybe(str()),
        terminal: bool(),
        next: arr(obj({ to: str(), actor: str(), key: maybe(str()), back: bool() })),
      }),
    ),
    roles: arr(obj({ id: str(), zh: str(), stages: strArr() })),
    dispatchRoles: obj({}, { open: true, note: '阶段 → 派工角色（DISPATCH_ROLES 投影）' }),
    workingStages: obj({}, { open: true, note: '派工入口阶段 → 插件写的工作阶段（WORKING_STAGE 投影）' }),
    terminalStages: strArr(),
    aggregateRound: str(),
  }),
  /* M3（T-20261201233719）：项目 ↔ 远程仓绑定命令面（写 .agents/flow/remote.json）。 */
  'remote.bind': obj(
    {
      bound: bool(),
      binding: obj({ schema: int(), provider: enumOf(['github', 'local']), owner: str(), repo: str(), labels: strArr(), boundAt: str() }),
      path: str(),
      verified: bool(),
      warning: maybe(str()),
    },
    { optional: ['warning'], note: 'verified=false 表示 --no-verify 强制绑定；warning 与它同时出现' },
  ),
  'remote.unbind': obj({ bound: bool(), removed: bool(), path: str() }),
  'remote.status': obj(
    {
      bound: bool(),
      path: str(),
      binding: maybe(obj({ schema: int(), provider: enumOf(['github', 'local']), owner: str(), repo: str(), labels: strArr(), boundAt: str() })),
      origin: maybe(obj({ provider: str(), owner: str(), repo: str(), url: str() })),
      matchesOrigin: maybe(bool()),
      tasks: obj({ linked: int(), local: int(), excluded: int() }),
      error: maybe(str()),
    },
    { optional: ['error'], note: '未绑定时 binding=null、matchesOrigin=null（判不出）；origin 读不到也为 null' },
  ),
  // 面板状态快照（T-20261112154725）：前端唯一允许读的台账面，载荷由
  // lib/state-snapshot.mjs 的只读投影产出，属于 core 自有载荷（开放对象）。
  state: obj(
    { ok: bool(), generatedAt: str(), root: str(), roots: arr(obj({ path: str(), name: str() })), error: maybe(obj({ code: str(), message: str() }, { open: true })) },
    { optional: ['error'], open: true, note: '面板快照载荷：顶层四键由契约保证，其余节（contract/experiments/tasks/gates/heartbeats/decisions/description/head）是 core 投影' },
  ),
  // aspect 锁命令面（T-20261112183138 裁定 6）：一个 SPEC 键 + 五个子命令，data 形状是并集。
  aspect: union(
    // list：定义投影 + 全部锁 + 计数；source（定义来源）与 swept（惰性清扫回收的 aspect）都可选。
    obj(
      {
        aspects: arr(ref('aspectDefinition')),
        locks: arr(ref('aspectLock')),
        counts: obj({ total: int(), held: int(), releasable: int(), aspects: int() }),
        source: str(),
        swept: strArr(),
      },
      { optional: ['source', 'swept'], note: 'source 只在 docs/module-domain.json 存在时出现；swept 只在本次惰性清扫回收了锁时出现' },
    ),
    // acquire：拿到锁，或被活着的占用方挡住（裁定 6：不阻断，标 pending）。
    union(
      obj({ acquired: bool(), lock: ref('aspectLock') }),
      obj({ acquired: bool(), holder: maybe(ref('aspectLock')), waitedMs: int() }),
    ),
    // renew：续租成功带新 lock；失败只带 reason（no-lock | not-owner）。
    // G7（T-20261202171525）：只给 --session 时是**会话级**续租——renewed 变成该会话持有
    // 的全部 aspect 名（数组），与 core 的 renewAspectLocksForSession 同形。
    union(
      obj({ renewed: bool(), lock: ref('aspectLock') }),
      obj({ renewed: bool(), reason: str() }),
      obj({ session: str(), renewed: strArr() }, { note: '会话级续租：renewed 是 aspect 名列表' }),
    ),
    // release：成功带 aspect/owner（force 释放还带 forced 与审计 reason）；失败只带 reason。
    // G7（T-20261202171525）：只给 --session 时是**会话级**释放——released 变成已释放的
    // aspect 名（数组），与 core 的 releaseAspectLocksForSession 同形（只碰本会话的锁）。
    union(
      obj(
        { released: bool(), aspect: str(), owner: obj({ session: str(), pid: maybe(int()) }), forced: bool(), reason: str() },
        { optional: ['forced', 'reason'], note: 'forced/reason 只在 --force 释放（必须给 reason 并写审计日志）时出现' },
      ),
      obj({ released: bool(), reason: str() }),
      obj({ session: str(), released: strArr() }, { note: '会话级释放：released 是 aspect 名列表' }),
    ),
    // sweep：清扫可回收锁，released/kept 各一行摘要。
    obj({
      root: str(),
      dir: str(),
      dryRun: bool(),
      released: arr(obj({ aspect: str(), state: str(), owner: maybe(str()) })),
      kept: arr(obj({ aspect: str(), state: str() })),
    }),
  ),
  backup: obj({ name: str(), path: str(), files: int(), bytes: int(), pruned: strArr() }),
  doctor: obj(
    {
      ok: bool(),
      root: str(),
      findings: arr(obj({ id: str(), level: str(), message: str(), hint: str() }, { optional: ['hint'] })),
      /* T-20261121181318：规则互斥只读检测（warn 语义，不影响 ok/退出码）。
         未初始化时整段省略；A/B 在 conflicts，C 在 sequenceSensitivity。 */
      consistency: obj({
        scannedAt: str(),
        conflicts: arr(
          obj(
            {
              id: str(),
              pair: str(),
              level: enumOf(['deadlock', 'downgraded', 'latent']),
              objectKey: str(),
              subject: strArr(),
              strength: obj({ a: str(), b: str() }),
              source: obj({ a: ref('ruleSource'), b: ref('ruleSource') }),
              rules: arr(ref('consistencyRule')),
              why: str(),
              suggestion: str(),
              observed: obj({}, { open: true, note: '实算观测：A=描述范围、B=空写域卡计数' }),
            },
            { optional: ['observed'] },
          ),
        ),
        undetermined: arr(obj({ id: str(), pair: str(), reason: str(), rules: arr(ref('consistencyRuleRef')) })),
        sequenceSensitivity: arr(
          obj(
            {
              id: str(),
              pair: str(),
              kind: enumOf(['sequence-sensitivity']),
              level: enumOf(['latent', 'warn']),
              objectKey: str(),
              subject: strArr(),
              source: obj({ a: ref('ruleSource'), b: ref('ruleSource') }),
              rules: arr(ref('consistencyRule')),
              why: str(),
              action: str(),
              observed: obj({}, { open: true, note: 'implementedPlans / timeBranchActivePlans / testsExistSkippedPlans' }),
            },
            { optional: ['observed'] },
          ),
        ),
        checked: obj({ pairs: int(), rules: int(), sourcesResolved: int() }),
      }),
    },
    { optional: ['consistency'], note: 'T-20261121181318：规则互斥只读检测附在 findings 之后；未初始化时省略' },
  ),

  'exp.list': arr(ref('experiment')),
  'exp.show': ref('experiment'),
  'exp.tree': arr(
    obj(Object.assign({}, EXPERIMENT.fields, { children: arr(ANY) }), {
      required: EXPERIMENT.required.concat(['children']),
      note: '实验记录 + children 子树（递归同构，元素按实验记录解读）',
    }),
  ),
  'exp.add': ref('experiment'),
  'exp.update': ref('experiment'),
  'exp.review': obj({
    id: str(),
    verdict: enumOf(['complete', 'incomplete']),
    branch: enumOf(['success', 'uncertain', 'failure', 'pivot']),
    missing: strArr(),
  }),
  'exp.productize': obj(
    { id: str(), already: bool() },
    { open: true, note: '产品化回执：首调写 productizeGate，重复调用 already:true' },
  ),
  'exp.cleanup': obj({
    id: str(),
    cleanup: obj({ flags: strArr(), code: strArr(), data: strArr() }),
    cleanupAt: str(),
    changed: bool(),
  }),
  'exp.rm': obj({ id: str(), removed: bool() }),

  'task.list': arr(ref('task')),
  // M4（T-20261202131547）：薄卡 show 额外带 derived（阶段/待审项由 GitHub 事实派生）。
  'task.show': obj(Object.assign({}, TASK.fields, { derived: maybe(ANY) }), { required: TASK.required }),
  'task.add': ref('task'),
  'task.update': ref('task'),
  'task.claim': ref('task'),
  'task.release': ref('task'),
  'task.dispatch-queue': ref('task'),
  'task.dispatch-ack': ref('task'),
  'task.dispatch-close': ref('task'),
  'task.dispatch-list': arr(ref('dispatchOrder')),
  'task.analysis': ref('task'),
  'task.dispatch': obj(Object.assign({}, TASK.fields, {
    dispatch: maybe(obj({ role: enumOf(['analyzer', 'implementer', 'reviewer']), owner: str(), from: str(), to: str(), artifact: maybe(ANY) }, { open: true })),
  }), { required: TASK.required, optional: ['dispatch'] }),
  // M4：--manual-pass/--manual-fail 的结果是「PR 评论回执」，不是任务记录，单列一支。
  'task.review': union(
    ref('task'),
    obj({ id: str(), url: str(), verdict: enumOf(['pass', 'fail']), stage: str(), reviewPending: strArr() }),
  ),
  /* M4：sync 逐卡 old → new（离线卡片保持上一次快照，计入 offline 不写盘）。 */
  'task.sync': obj({
    cards: arr(obj({ id: str(), before: str(), after: str(), reviewPending: strArr(), url: str() })),
    offline: int(),
    changed: int(),
  }),
  // M4：note 的评论回执（评论在 issue 上，本地只回链接与派生阶段）。
  'task.note': obj({ id: str(), url: str(), stage: str() }),
  // M2-lite：收口 + 远端校验回执（issue 关闭状态 / PR merged），记录形状不变。
  'task.done': obj(Object.assign({}, TASK.fields, { remoteCheck: REMOTE_CHECK }), { required: TASK.required }),
  'decision.update': ref('decision'),
  'config.get': CONFIG_VALUE,
  'config.set': CONFIG_WRITE_RESULT,
  'config.explain': CONFIG_EXPLAIN,
  'unit.list': arr(ref('unit')),
  'unit.show': ref('unit'),
  'unit.verify': UNIT_VERIFY,
  'trace.summary': TRACE_SUMMARY,
  'trace.record': TRACE_RECORD,
  mode: SIMPLE_MODE,
  new: SIMPLE_CARD,
  done: SIMPLE_CARD,
  list: arr(SIMPLE_CARD),
  'unit.add': UNIT_ADD,
  'worktree.new': WORKTREE_VIEW,
  // T-20261128085512：登记既有分支（幂等，重复登记只更新 base）。
  'worktree.adopt': WORKTREE_VIEW,
  'worktree.list': arr(WORKTREE_VIEW),
  'worktree.merge': WORKTREE_VIEW,
  'worktree.remove': WORKTREE_VIEW,
  'worktree.gc': WORKTREE_GC,
  'worktree.config': obj({ naming: enumOf(['task', 'scope']), manifest: str() }),
  'task.art': union(
    ref('task'),
    arr(ref('artifact')),
    obj({ task: str(), role: str(), artifact: ref('artifact'), content: str() }),
  ),
  'task.link': ref('task'),
  'task.unlink': ref('task'),
  'task.archive': obj(
    {
      archived: strArr(),
      candidates: int(),
      days: int(),
      cutoff: maybe(str()),
      dryRun: bool(),
      locked: bool(),
      closed: bool(),
    },
    {
      optional: ['closed'],
      note: 'closed:true 表示 archiveAfterDays=0 且未显式给天数；此时 cutoff 为 null（不归档）',
    },
  ),
  // T-20261201233926：物理清理（破坏性）——dryRun 时 removed 是「将被删除」清单，counts.removed 仍为 0。
  'task.prune': obj(
    {
      dryRun: bool(),
      status: strArr(),
      days: int(),
      cutoff: maybe(str()),
      counts: obj({ matched: int(), removed: int(), kept: int() }),
      removed: arr(obj({ id: str(), status: str(), created_at: maybe(str()) })),
      kept: arr(
        obj({
          id: str(),
          status: str(),
          created_at: maybe(str()),
          reason: str(),
          refs: strArr(),
        }),
      ),
      audit: maybe(str()),
      backup: maybe(str()),
    },
    {
      optional: ['cutoff', 'audit', 'backup'],
      note:
        'dryRun 缺省 true：removed 是「将被删除」清单，counts.removed 为 0；' +
        'apply 时 audit 是审计文件（.agents/flow/task-prune-audit.jsonl）、backup 是快照名；' +
        'kept 是状态/年龄命中但被跳过的卡（reason: referenced | created-at-unreadable）',
    },
  ),
  'task.sweep': obj({
    olderThanHours: int(),
    scanned: int(),
    closed: arr(ref('task')),
    skipped: obj({}, { open: true, note: '按跳过原因计数（如 not-utterance）' }),
    dryRun: bool(),
    locked: bool(),
  }),
  'task.normalize': TASK_NORMALIZE,
  /* G4（T-20261202171525）：分析期否决三种回执（同一命令键的三个分支）。
     主任务否决：停在 analyzing，另建 modify/delete 决策（decision 指向它，created 说它是否新建）；
     子任务否决：会话自决，不建决策，父任务 notes 记一行；
     答否决：applied=false 表示已无待办决策（自动路径已应用过），不是失败。 */
  'task.veto': union(
    obj({ task: ref('task'), decision: ref('decision'), created: bool() }),
    obj({ task: ref('task'), parent: maybe(ref('task')) }),
    obj({ task: ref('task'), decision: maybe(ref('decision')), applied: bool() }),
  ),
  'task.next': TASK_NEXT,
  'task.verify': TASK_VERIFY,
  'task.rm': obj({ id: str(), removed: bool() }),

  'gate.list': arr(ref('gate')),
  'gate.show': ref('gate'),
  'gate.add': ref('gate'),
  'gate.update': ref('gate'),
  'gate.enable': ref('gate'),
  'gate.disable': ref('gate'),
  'gate.rm': obj({ id: str(), removed: bool() }),
  'gate.run': union(
    ref('gateRun'),
    obj({
      phase: str(),
      runs: arr(ref('gateRun')),
      skipped: strArr(),
      segments: obj({
        structure: obj({ gates: int(), failed: strArr(), ok: bool() }),
        behavior: obj({ gates: int(), failed: strArr(), ok: bool() }),
      }),
    }),
  ),
  'gate.logs': arr(ref('gateRun')),
  'gate.install-hook': obj(
    {
      hook: str(),
      gitRoot: str(),
      phase: enumOf(GATE_PHASE),
      installed: bool(),
      removed: bool(),
      changed: bool(),
      hooksPath: maybe(str()),
    },
    { note: 'hook 落点；hooksPath=core.hooksPath（null 表示 .git/hooks）' },
  ),
  'gate.docs-sync': obj(
    {
      ok: bool(),
      warnOnly: bool(),
      issues: arr(obj({ code: str(), file: str(), line: int(), name: str(), suggestion: maybe(str()), text: str(), fix: str() }, { open: true })),
      numericReport: arr(obj({ file: str(), line: int(), value: int(), unit: str(), text: str() }, { open: true })),
      checked: obj({ files: int(), commands: int(), tools: int() }),
    },
    { note: 'docs-sync：命令/工具名一致性；numericReport 仅报告；warn-only 时 issues 仍返回但 exit 0' },
  ),
  'gate.card-format': obj(
    {
      ok: bool(),
      cards: int(),
      issues: arr(obj({ id: str(), code: str(), message: str(), fix: str() }, { open: true })),
      /* M3：远程卡跳过 analysis/review 内容检查的**可见**记录（不是静默通过）。 */
      skipped: arr(obj({ card: str(), code: str(), node: enumOf(['remote']) })),
      warnOnly: bool(),
    },
    {
      optional: ['warnOnly', 'skipped'],
      note: '--warn-only：发现问题也 exit 0；warnOnly 只在确实有 issue 时出现，issues 每项含 id/code/message/fix；skipped 只在有远程卡跳过内容检查时出现',
    },
  ),
  'gate.seed-migrate': obj(
    { changed: bool(), refreshed: bool(), inserted: bool(), gate: str(), steps: strArr() },
    { note: 'changed=本次是否写盘；refreshed/inserted 标注刷新/插入动作；steps 是 precommit 的步骤 id 序列' },
  ),

  'heartbeat.start': obj(Object.assign({}, HEARTBEAT.fields, STATUS_BLOCK.fields, { createdTask: maybe(str()) }), {
    required: HEARTBEAT.required.concat(STATUS_BLOCK.required),
    optional: ['title', 'createdTask'],
    note: '心跳记录 + 项目状态块（stack/counts/team/capture/unfinished/recentCaptured）；createdTask 只在自动建卡时出现',
  }),
  'heartbeat.update': obj(Object.assign({}, HEARTBEAT.fields, STATUS_BLOCK.fields), {
    required: HEARTBEAT.required.concat(STATUS_BLOCK.required),
    optional: ['title'],
    note: '心跳记录 + 项目状态块',
  }),
  'heartbeat.end': ref('heartbeat'),
  'heartbeat.list': obj({
    root: str(),
    dir: str(),
    items: arr(ref('heartbeatItem')),
    counts: obj({ total: int(), active: int(), stale: int(), dead: int(), hidden: int() }),
    hiddenByVisibility: int(),
    livenessEvidence: maybe(str()),
    leaseSeconds: maybe(int()),
  }),
  'heartbeat.status': obj({
    active: bool(),
    liveness: enumOf(LIVENESS),
    reason: str(),
    ageSeconds: maybe(int()),
    livenessEvidence: maybe(str()),
    leaseExpiresAt: maybe(str()),
    provenance: maybe(str()),
    session: str(),
    sessionSource: str(),
    supply: obj({ sessionSource: str(), activeSessions: strArr(), processSession: str(), envSession: maybe(str()) }),
    record: maybe(ref('heartbeat')),
    taskStage: maybe(enumOf(STAGES)),
    taskStageZh: maybe(str()),
  }),
  'heartbeat.rm': obj({ session: str(), removed: bool() }),
  'heartbeat.gc': obj({
    root: str(),
    dir: str(),
    removed: strArr(),
    kept: int(),
    dryRun: bool(),
    olderThanHours: maybe(int()),
  }),

  'decision.ask': obj({ decision: ref('decision'), created: bool() }),
  'decision.list': obj({
    items: arr(
      obj(Object.assign({}, DECISION.fields, { escalated: bool(), turnAge: maybe(int()), ageSeconds: int() }), {
        required: DECISION.required.concat(['escalated', 'turnAge', 'ageSeconds']),
        note: '决策记录 + 判活投影三字段',
      }),
    ),
    counts: obj({
      open: int(),
      blocking: int(),
      escalated: int(),
      answered: int(),
      withdrawn: int(),
      superseded: int(),
      total: int(),
    }),
  }),
  'decision.show': ref('decision'),
  'decision.answer': obj(Object.assign({}, DECISION.fields, { vetoApplied: bool(), vetoWarning: str() }), {
    required: DECISION.required,
    optional: ['vetoApplied', 'vetoWarning'],
    note: '决策记录；答复触发否决时追加 vetoApplied/vetoWarning',
  }),
  'decision.withdraw': ref('decision'),
  'decision.gc': obj({ removed: strArr(), kept: int(), dryRun: bool() }),

  // 面板指令 inbox（T-20261115110334）：list 与 ack 都只碰 `.agents/flow/inbox/`，
  // 形状与 HTTP ack 的响应一致（`{acked, unreadCount}`），审计 actor=cli。
  'instruction.list': obj({
    items: arr(
      obj(
        { id: str(), at: str(), text: str(), cardId: str() },
        { optional: ['cardId'], note: 'inbox 项：文本最多 4000 字符；前 3 条即最近未读摘要' },
      ),
    ),
    unreadCount: int(),
  }),
  'instruction.ack': obj({ acked: strArr(), unreadCount: int() }),
  /* G5（T-20261202171525）：投递回执。deduplicated=true 表示同正文+同卡已在未读队列里
     （面板重试不重复入队），此时 id/at 是既有那条的。delivery 只有 inbox|deduplicated
     两个真值：投递到活会话是宿主能力，CLI 侧不声称。 */
  'instruction.add': obj(
    {
      id: str(),
      at: str(),
      text: str(),
      cardId: str(),
      actor: str(),
      delivery: enumOf(['inbox', 'deduplicated']),
      deduplicated: bool(),
      unreadCount: int(),
    },
    { optional: ['cardId'], note: 'cardId 只在投递时给了 --card-id 才回显' },
  ),

  'desc.status': DESC_STATUS,
  'desc.build': DESC_BUILD,
  'desc.show': DESC_SHOW,
  'desc.set': DESC_SET,
  'desc.plan': DESC_PLAN,
  'desc.apply': DESC_APPLY,
  'desc.render': DESC_RENDER,

  'check.list': CHECK_LIST,
  'check.staged': RUN_OUTPUT,
  'check.release-baseline': RUN_OUTPUT,
  'check.state': RUN_OUTPUT,
  'check.doc': RUN_OUTPUT,
  'check.decisions': CHECK_DECISIONS,
  'check.experiments': CHECK_EXPERIMENTS,
  'check.tasks': CHECK_TASKS,
  'check.description': CHECK_DESCRIPTION,
  'check.issue-drift': CHECK_ISSUE_DRIFT,
})

/**
 * 工具面形状（**不进** flow --json 信封）。
 *
 * 用户边界把「契约面」定为 CLI；插件工具（flow_task 等）的输出是另一个 adapter，
 * 但它的字段同样会被前端/日志消费。这里登记它们是为了「一处登记、全仓可查」，
 * 而不是把它们塞进 CLI 表——那会造出永远不会出现在 --json 里的幽灵形状。
 */
const DISPATCH_RESULT = union(
  // 成功派工：childId/role/provider/model/from/to，aspect 是本次占用结果（additive）。
  obj(
    {
      childId: str(),
      role: str(),
      provider: str(),
      model: str(),
      degraded: str(),
      from: str(),
      to: str(),
      aspect: ref('dispatchAspect'),
      auto: bool(),
    },
    { optional: ['degraded', 'aspect', 'auto'], note: '自动派工时追加 auto:true；aspect 只在经过 aspect 占用逻辑时出现' },
  ),
  // 自动派工失败（台账已写成功，调用方决定重试）：只带 ok/code/error。
  obj({ auto: bool(), ok: bool(), code: str(), error: str() }),
)

/** 工具面形状表：键是「工具/动作」，不是命令键。 */
export const TOOL_SHAPES = Object.freeze({
  'flow_task.dispatch': DISPATCH_RESULT,
})

/** 信封里成功/失败两支的字段集（契约文档与前端判据）。 */
export const ENVELOPE_SHAPE = Object.freeze({
  success: ['schemaVersion', 'ok', 'data', 'warnings'],
  failure: ['schemaVersion', 'ok', 'error', 'warnings'],
})

// ---------------------------------------------------------------- 校验器

const INSERTION_HINT = '（新增/改名/删除字段必须同步 lib/cli/contract.mjs 与 docs/cli-contract.md）'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function describeShape(shape) {
  if (shape === null || typeof shape !== 'object') return '（未登记的坏形状）'
  switch (shape.kind) {
    case 'any':
      return 'any'
    case 'ref':
      return 'record:' + String(shape.name)
    case 'array':
      return 'array'
    case 'union':
      return 'union'
    case 'null':
      return 'null'
    default:
      return shape.kind
  }
}

/**
 * 校验一个值是否符合登记的形状。
 *
 * 错误消息以「路径：」开头，前端/测试可直接定位。空数组 = 通过。
 *
 * @returns {string[]}
 */
export function validateShape(shape, value, path = '$', options = {}) {
  const ctx = options !== null && typeof options === 'object' ? options : {}
  const errors = []
  if (shape === null || typeof shape !== 'object') return [path + '：契约里的形状缺失或不是对象']
  if (shape.nullable === true && value === null) return errors
  switch (shape.kind) {
    case 'any':
      return errors
    case 'ref': {
      const target = RECORD_SHAPES[shape.name]
      if (target === undefined) return [path + '：契约引用了未登记的记录形状 ' + String(shape.name)]
      const seen = ctx.seen instanceof Set ? ctx.seen : new Set()
      if (seen.has(shape.name)) return [path + '：记录形状 ' + shape.name + ' 递归引用自己（契约缺陷）']
      const nextSeen = new Set(seen)
      nextSeen.add(shape.name)
      return validateShape(target, value, path, { ...ctx, seen: nextSeen })
    }
    case 'null':
      return value === null ? errors : [path + '：期望 null，实际 ' + typeName(value)]
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean': {
      const expected = shape.kind
      if (expected === 'string' && typeof value !== 'string') {
        return [path + '：期望 string，实际 ' + typeName(value)]
      }
      if (expected === 'number' && (typeof value !== 'number' || Number.isFinite(value) === false)) {
        return [path + '：期望有限 number，实际 ' + typeName(value)]
      }
      if (expected === 'integer' && Number.isInteger(value) === false) {
        return [path + '：期望 integer，实际 ' + typeName(value)]
      }
      if (expected === 'boolean' && typeof value !== 'boolean') {
        return [path + '：期望 boolean，实际 ' + typeName(value)]
      }
      if (Array.isArray(shape.enum) && shape.enum.includes(value) === false) {
        return [path + '：值 ' + JSON.stringify(value) + ' 不在枚举 ' + shape.enum.join('|') + ' 内']
      }
      return errors
    }
    case 'array': {
      if (Array.isArray(value) === false) return [path + '：期望 array，实际 ' + typeName(value)]
      value.forEach((item, index) => {
        errors.push(...validateShape(shape.items, item, path + '[' + index + ']', ctx))
      })
      return errors
    }
    case 'object': {
      if (isPlainObject(value) === false) return [path + '：期望 object，实际 ' + typeName(value)]
      const fields = isPlainObject(shape.fields) ? shape.fields : {}
      const required = Array.isArray(shape.required) ? shape.required : Object.keys(fields)
      for (const name of required) {
        if (Object.hasOwn(value, name) === false) {
          errors.push(path + '.' + name + '：缺少必填字段（契约登记为 ' + describeShape(fields[name]) + '）')
        }
      }
      for (const [name, fieldShape] of Object.entries(fields)) {
        if (Object.hasOwn(value, name) === false) continue
        errors.push(...validateShape(fieldShape, value[name], path + '.' + name, ctx))
      }
      if (shape.open !== true) {
        for (const name of Object.keys(value)) {
          if (Object.hasOwn(fields, name)) continue
          errors.push(path + '.' + name + '：未登记字段' + INSERTION_HINT)
        }
      }
      return errors
    }
    case 'union': {
      const branches = Array.isArray(shape.of) ? shape.of : []
      if (branches.length === 0) return [path + '：union 没有任何分支（契约缺陷）']
      let best = null
      for (const branch of branches) {
        const branchErrors = validateShape(branch, value, path, ctx)
        if (branchErrors.length === 0) return errors
        if (best === null || branchErrors.length < best.length) best = branchErrors
      }
      return [
        path + '：不匹配任何已登记分支（共 ' + branches.length + ' 个）；最接近的分支错误：' + (best ?? []).join('；'),
      ]
    }
    default:
      return [path + '：未知的形状 kind ' + JSON.stringify(shape.kind)]
  }
}

/**
 * 校验 flow --json 信封（不含 data 的具体形状）。
 *
 * @returns {string[]} 错误消息；空数组 = 通过。
 */
export function validateEnvelope(value) {
  if (isPlainObject(value) === false) return ['$：信封期望 JSON 对象，实际 ' + typeName(value)]
  const errors = []
  for (const name of Object.keys(value)) {
    if (['schemaVersion', 'ok', 'data', 'error', 'warnings'].includes(name)) continue
    errors.push('$.' + name + '：信封顶层未登记字段' + INSERTION_HINT)
  }
  if (value.schemaVersion !== CLI_CONTRACT_VERSION) {
    errors.push(
      '$.schemaVersion：期望 ' +
        CLI_CONTRACT_VERSION +
        '，实际 ' +
        JSON.stringify(value.schemaVersion) +
        '（前端按此判断兼容性）',
    )
  }
  if (typeof value.ok !== 'boolean') {
    errors.push('$.ok：期望 boolean，实际 ' + typeName(value.ok))
    return errors
  }
  if (Array.isArray(value.warnings) === false) {
    errors.push('$.warnings：期望 array（可为空），实际 ' + typeName(value.warnings))
  } else {
    value.warnings.forEach((warning, index) => {
      if (typeof warning !== 'string') errors.push('$.warnings[' + index + ']：期望 string，实际 ' + typeName(warning))
    })
  }
  if (value.ok === true) {
    if (Object.hasOwn(value, 'data') === false) errors.push('$.data：成功信封必须带 data 字段（可以为 null）')
    if (Object.hasOwn(value, 'error')) errors.push('$.error：成功信封不得带 error')
  } else {
    if (Object.hasOwn(value, 'data')) errors.push('$.data：失败信封不得带 data')
    if (isPlainObject(value.error) === false) {
      errors.push('$.error：失败信封必须带 error 对象，实际 ' + typeName(value.error))
    } else {
      if (typeof value.error.code !== 'string' || value.error.code === '') {
        errors.push('$.error.code：期望非空 string，实际 ' + typeName(value.error.code))
      }
      if (typeof value.error.message !== 'string') {
        errors.push('$.error.message：期望 string，实际 ' + typeName(value.error.message))
      }
    }
  }
  return errors
}

/**
 * 校验一条命令的 data 形状。
 *
 * @param {string} key 形如 "status" / "task.next" / "check.tasks"
 * @param {unknown} data 已解析的 JSON data
 * @returns {string[]}
 */
export function validateCommandData(key, data) {
  if (typeof key !== 'string' || key === '') return ['命令键为空']
  const shape = DATA_SHAPES[key]
  if (shape === undefined) return ['命令 ' + key + '：契约未登记它的 data 形状' + INSERTION_HINT]
  return validateShape(shape, data, '$.data')
}

/** 信封 + data 一次校验完（契约测试用这个）。 */
export function validateInvocation(key, envelope) {
  const errors = validateEnvelope(envelope)
  if (errors.length > 0) return errors
  if (envelope.ok !== true) return errors
  return validateCommandData(key, envelope.data)
}

/** 已登记的命令键（升序）。前端/测试可据此确认覆盖。 */
export function commandKeys() {
  return Object.keys(DATA_SHAPES).sort()
}

/**
 * 机器可读的契约描述（可 JSON.stringify，供非 JS 前端平台消费）。
 *
 * @returns {object}
 */
export function contractDocument() {
  return {
    schemaVersion: CLI_CONTRACT_VERSION,
    surface: 'flow <command> --json（packages/cli/bin/flow.mjs 的 stdout，单行 JSON）',
    exitCodes: CLI_EXIT_CODES,
    checkExitCodes: CHECK_EXIT_CODES,
    errorCodeToExit: EXIT_CODE_BY_ERROR_CODE,
    checkErrorCodeToExit: CHECK_EXIT_CODE_BY_ERROR_CODE,
    envelope: {
      success: {
        shape: ENVELOPE_SHAPE.success,
        fields: {
          schemaVersion: { kind: 'integer', required: true, note: '契约版本，破坏性变更才 +1' },
          ok: { kind: 'boolean', required: true, note: '恒为 true' },
          data: { required: true, note: '命令各自的 data 形状（见 commands）' },
          warnings: { kind: 'array<string>', required: true, note: '恒为数组，可为空；--json 下不写 stderr' },
        },
      },
      failure: {
        shape: ENVELOPE_SHAPE.failure,
        fields: {
          schemaVersion: { kind: 'integer', required: true },
          ok: { kind: 'boolean', required: true, note: '恒为 false' },
          error: {
            kind: 'object',
            required: true,
            note: 'error.code 是机器判据（见 errorCodeToExit），error.message 是人类文案；check 族额外带 check/exitCode/stdout/stderr',
          },
          warnings: { kind: 'array<string>', required: true },
        },
      },
    },
    records: RECORD_SHAPES,
    commands: DATA_SHAPES,
    // 工具面（非 --json 信封）：字段同样被消费，但不在 CLI 契约面内。
    toolShapes: TOOL_SHAPES,
  }
}

/**
 * 把 bin 传来的信封对象规范化成契约信封（补 schemaVersion、固定字段顺序）。
 * 只处理带布尔 ok 的对象；其它载荷原样返回（emitJson 仍是通用出口）。
 */
export function canonicalEnvelope(payload) {
  if (isPlainObject(payload) === false || typeof payload.ok !== 'boolean') return payload
  const { ok, data, error, warnings, ...rest } = payload
  const envelope = { schemaVersion: CLI_CONTRACT_VERSION, ok }
  if (ok === true) envelope.data = data
  else envelope.error = error
  envelope.warnings = Array.isArray(warnings) ? warnings : []
  return { ...envelope, ...rest }
}
