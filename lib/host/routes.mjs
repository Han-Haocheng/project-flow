// project-flow — Host write routes: init (create a ledger) and gate (toggle one
// gate). Both are the only writes the panel can perform; they hand the root to
// lib/core.mjs after the same root scoping the read route applies. Split out of
// index.js so the route surface has its own write region (docs/module-boundaries.md).

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { brief, isPlainObject } from '../state-snapshot.mjs'
import { nowIso } from '../util/time.mjs'
import { contract as backendContract, decisions, gates } from '../backend/api.mjs'
import { contractRevision, writeContractConfig } from '../store/contract.mjs'
import { resolveProjectRoot } from '../store/git-root.mjs'
import {
  MAX_INIT_BODY_BYTES,
  MAX_INIT_CREATED,
  MAX_INIT_WARNINGS,
  canonicalRoot,
  hasStoreAsync,
  isDirectory,
  listWorkspaces,
  originAllowed,
  readBody,
  rootAccepted,
  rootName,
  sendError,
  sendJson,
} from './shared.mjs'

// ------------------------------------------------------------------ init HTTP
//
// One of the two writes on the HTTP surface. It never touches the store
// directly: after the same root scoping as the read endpoint it hands the
// directory to lib/core.mjs, so validation, locking and the atomic write stay
// in one place.

/**
 * Read the request body as UTF-8 text, bounded by `limit` bytes. Oversized
 * bodies resolve immediately with `{ tooLarge: true }` and are drained in the
 * background, so the caller can answer 400 without waiting for — or stalling on
 * — the rest of the stream. A request without a readable stream yields ''.
 */
export async function handleInit(ctx, request, response) {
  const method = String(request.method ?? 'POST').toUpperCase()
  if (method !== 'POST') {
    try {
      response.setHeader('allow', 'POST')
    } catch {
      // ignore
    }
    sendError(response, 405, 'method-not-allowed')
    return
  }

  if (!originAllowed(ctx, request)) {
    sendError(response, 403, 'forbidden')
    return
  }

  const body = await readBody(request)
  if (body.tooLarge) {
    sendError(response, 400, 'bad-request', `request body exceeds ${MAX_INIT_BODY_BYTES} bytes`)
    return
  }

  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch (error) {
    sendError(response, 400, 'bad-request', brief(error))
    return
  }
  if (!isPlainObject(parsed)) {
    sendError(response, 400, 'bad-request', 'request body must be a JSON object')
    return
  }

  const requested = parsed.root
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    sendError(response, 400, 'bad-root', 'root must name the workspace directory')
    return
  }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) {
    sendError(response, 400, 'bad-root', `root is not an existing directory: ${root}`)
    return
  }

  let workspaces
  try {
    workspaces = listWorkspaces(ctx)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }
  if ((await rootAccepted(root, workspaces)) === false) {
    sendError(
      response,
      400,
      'unknown-root',
      'root is neither a registered workspace, inside one, nor a directory with a flow store',
    )
    return
  }

  const name = await rootName(root, workspaces)

  let result
  try {
    // The shared writer: api.contract.initProject keeps validation, locking and the
    // atomic write in one place (the same entry the CLI uses).
    result = backendContract.initProject(root, { name })
  } catch (error) {
    const conflict = error !== null && error !== undefined && typeof error === 'object' && error.code === 'conflict'
    sendError(response, conflict ? 409 : 500, 'init-failed', brief(error, 300))
    return
  }

  const created = Array.isArray(result?.created)
    ? result.created.filter((item) => typeof item === 'string').slice(0, MAX_INIT_CREATED)
    : []
  const warnings = Array.isArray(result?.warnings)
    ? result.warnings.filter((item) => typeof item === 'string').slice(0, MAX_INIT_WARNINGS)
    : []
  // Nothing created + the writer's own "already-initialized" warning means the
  // store was there before this call.
  const alreadyInitialized = created.length === 0 && warnings.some((line) => line.startsWith('already-initialized:'))

  sendJson(response, 200, {
    ok: true,
    root,
    name,
    alreadyInitialized,
    created,
    warnings,
  })
}


// ------------------------------------------------------------------ config HTTP
//
// 面板开关 UI（T-20261114112214）：POST {root,key,value,expectedRevision?,actor?,reason?}。
// 写路径不复制：与 `flow config set` 共用 writeContractConfig（写锁 + CAS + 非法值拒绝 +
// config-audit 追加）；本 handler 只做 HTTP 包装与 root containment。

/** Current flow.json CAS revision (sha256 first 16) or null when unreadable. */
function configRevisionOf(root) {
  try {
    return contractRevision(root)
  } catch {
    return null
  }
}

export async function handleConfig(ctx, request, response) {
  const method = String(request.method ?? 'POST').toUpperCase()
  if (method !== 'POST') {
    try {
      response.setHeader('allow', 'POST')
    } catch {
      // ignore
    }
    sendError(response, 405, 'method-not-allowed')
    return
  }
  if (!originAllowed(ctx, request)) {
    sendError(response, 403, 'forbidden')
    return
  }
  const body = await readBody(request)
  if (body.tooLarge) {
    sendError(response, 400, 'bad-request', `request body exceeds ${MAX_INIT_BODY_BYTES} bytes`)
    return
  }
  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch (error) {
    sendError(response, 400, 'bad-request', brief(error))
    return
  }
  if (!isPlainObject(parsed)) {
    sendError(response, 400, 'bad-request', 'request body must be a JSON object')
    return
  }
  const requested = parsed.root
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    sendError(response, 400, 'bad-root', 'root must name the workspace directory')
    return
  }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) {
    sendError(response, 400, 'bad-root', `root is not an existing directory: ${root}`)
    return
  }
  let workspaces
  try {
    workspaces = listWorkspaces(ctx)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }
  if ((await rootAccepted(root, workspaces)) === false) {
    sendError(
      response,
      400,
      'unknown-root',
      'root is neither a registered workspace, inside one, nor a directory with a flow store',
    )
    return
  }
  const storeRoot = resolveProjectRoot(root)
  if ((await hasStoreAsync(storeRoot)) === false) {
    sendError(response, 400, 'bad-request', `no flow store in ${storeRoot}; run: node bin/flow.mjs init`)
    return
  }
  const expectedRevision = typeof parsed.expectedRevision === 'string' ? parsed.expectedRevision.trim() : ''
  if (expectedRevision === '') {
    /* Programmable retry token (T-20261114190334): the read projection exposes the same
       value under settings.autoDispatch.revision, but a caller that hit this branch
       already has the response -- put the current revision in the error body too, so no
       extra GET is required to make the retry mechanical. */
    const currentRevision = configRevisionOf(storeRoot)
    sendJson(response, 400, {
      ok: false,
      error: {
        code: 'missing-expected-revision',
        message:
          'expectedRevision is required; GET /api/project-flow/state?root=... first and retry with the returned revision' +
          (currentRevision === null ? '' : ' (current revision: ' + currentRevision + ')'),
      },
      ...(currentRevision === null ? {} : { data: { revision: currentRevision, expectedRevision: currentRevision } }),
    })
    return
  }
  const key = typeof parsed.key === 'string' ? parsed.key.trim() : ''
  if (key !== 'dispatch.auto') {
    sendError(response, 400, 'bad-request', 'unsupported config key ' + JSON.stringify(parsed.key) + '; only dispatch.auto')
    return
  }
  if (parsed.value !== null && typeof parsed.value !== 'boolean') {
    sendError(response, 400, 'bad-request', 'config value for dispatch.auto must be a boolean or null (clear)')
    return
  }
  let result
  try {
    result = writeContractConfig(root, {
      key,
      value: parsed.value,
      expectedRevision,
      ...(typeof parsed.actor === 'string' && parsed.actor.trim() !== '' ? { actor: parsed.actor.trim() } : {}),
      ...(typeof parsed.reason === 'string' && parsed.reason.trim() !== '' ? { reason: parsed.reason.trim() } : {}),
    })
  } catch (error) {
    const message = brief(error, 300)
    const conflict = isPlainObject(error) === false && error !== null && typeof error === 'object' && error.code === 'conflict'
      ? true
      : error !== null && typeof error === 'object' && error.code === 'conflict'
    const currentRevision = configRevisionOf(storeRoot)
    sendJson(response, conflict ? 409 : 400, {
      ok: false,
      error: { code: conflict ? 'conflict' : 'bad-request', message },
      ...(currentRevision === null ? {} : { data: { revision: currentRevision, expectedRevision: currentRevision } }),
    })
    return
  }
  sendJson(response, 200, {
    ok: true,
    data: { key: result.key, value: result.after, revision: result.revision, writtenRoot: storeRoot },
  })
}



// --------------------------------------------------------- panel instruction HTTP
// 面板指令（T-20261114163047）：只投递，不执行；优先注入宿主会话，否则写 inbox。
const INBOX_REL = '.agents/flow/inbox'
const INSTRUCTION_AUDIT_REL = '.agents/flow/instruction-audit.jsonl'

function appendInstructionAudit(root, entry) {
  try {
    mkdirSync(join(root, '.agents', 'flow'), { recursive: true })
    appendFileSync(join(root, INSTRUCTION_AUDIT_REL), JSON.stringify(entry) + '\n', 'utf8')
  } catch { /* 审计失败不改变投递结果 */ }
}

function tryInjectInstruction(ctx, text) {
  try {
    const sessions = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
    if (sessions === null || sessions === undefined) return ""
    for (const name of ['injectUserMessage', 'deliverUserMessage', 'sendUserMessage', 'inject', 'deliver']) {
      if (typeof sessions[name] !== "function") continue
      try {
        sessions[name](text)
        return "session"
      } catch { /* try next */ }
    }
  } catch { /* fall through */ }
  return ""
}

function readInboxItems(root) {
  const dir = join(root, INBOX_REL)
  const items = []
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.json') === false) continue
      try { items.push(JSON.parse(readFileSync(join(dir, name), "utf8"))) } catch { /* skip */ }
    }
  } catch { /* no inbox */ }
  return items
}

export async function handleInstruction(ctx, request, response) {
  const method = String(request.method ?? "POST").toUpperCase()
  if (method !== "POST") {
    try { response.setHeader("allow", "POST") } catch { /* ignore */ }
    sendError(response, 405, "method-not-allowed")
    return
  }
  if (!originAllowed(ctx, request)) { sendError(response, 403, "forbidden"); return }
  const body = await readBody(request)
  if (body.tooLarge) { sendError(response, 400, "bad-request", "request body too large"); return }
  let parsed
  try { parsed = JSON.parse(body.text) } catch (error) { sendError(response, 400, "bad-request", brief(error)); return }
  if (!isPlainObject(parsed)) { sendError(response, 400, "bad-request", "request body must be a JSON object"); return }
  const requested = parsed.root
  if (typeof requested !== "string" || requested.trim().length === 0) { sendError(response, 400, "bad-root", "root must name the workspace directory"); return }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) { sendError(response, 400, "bad-root", "root is not an existing directory: " + root); return }
  let workspaces
  try { workspaces = listWorkspaces(ctx) } catch (error) { sendError(response, 500, "internal", brief(error)); return }
  if ((await rootAccepted(root, workspaces)) === false) { sendError(response, 400, "unknown-root", "root is neither a registered workspace, inside one, nor a directory with a flow store"); return }
  if ((await hasStoreAsync(root)) === false) { sendError(response, 400, "bad-request", "no flow store in " + root + "; run: node bin/flow.mjs init"); return }
  const text = typeof parsed.text === "string" ? parsed.text.trim() : ""
  if (text === "") { sendError(response, 400, "bad-request", "text is required"); return }
  if (text.length > 4000) { sendError(response, 400, "bad-request", "text exceeds 4000 characters"); return }
  const cardId = typeof parsed.cardId === "string" && parsed.cardId.trim() !== "" ? parsed.cardId.trim() : ""
  const actor = typeof parsed.actor === "string" && parsed.actor.trim() !== "" ? parsed.actor.trim() : "panel"
  const at = nowIso()
  const existing = readInboxItems(root).find((item) => isPlainObject(item) && item.text === text && (item.cardId ?? "") === cardId)
  if (existing !== undefined && typeof existing.id === "string") {
    appendInstructionAudit(root, { at, text, actor, delivery: "deduplicated" })
    sendJson(response, 200, { ok: true, data: { id: existing.id, delivery: "deduplicated", deduplicated: true } })
    return
  }
  const delivery = tryInjectInstruction(ctx, text)
  let id
  if (delivery === "session") {
    id = "I-" + String(Date.now())
  } else {
    const hash = createHash("sha256").update(text + "|" + cardId).digest("hex").slice(0, 8)
    id = "I-" + String(Date.now()) + "-" + hash
    try {
      const dir = join(root, INBOX_REL)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ id, at, text, ...(cardId === "" ? {} : { cardId }) }, null, 2) + "\n", "utf8")
    } catch (error) { sendError(response, 500, "internal", brief(error)); return }
  }
  appendInstructionAudit(root, { at, text, actor, delivery: delivery === "session" ? "session" : "inbox" })
  sendJson(response, 200, { ok: true, data: { id, delivery: delivery === "session" ? "session" : "inbox" } })
}


// ------------------------------------------------------ panel instruction ack
// 读走即归档（T-20261114204511）：把 inbox 文件移到 inbox/archive/，payload 只数未归档项。
export async function handleInstructionAck(ctx, request, response) {
  const method = String(request.method ?? "POST").toUpperCase()
  if (method !== "POST") { try { response.setHeader("allow", "POST") } catch { /* ignore */ } sendError(response, 405, "method-not-allowed"); return }
  if (!originAllowed(ctx, request)) { sendError(response, 403, "forbidden"); return }
  const body = await readBody(request)
  let parsed
  try { parsed = JSON.parse(body.text) } catch (error) { sendError(response, 400, "bad-request", brief(error)); return }
  if (!isPlainObject(parsed)) { sendError(response, 400, "bad-request", "request body must be a JSON object"); return }
  const requested = parsed.root
  if (typeof requested !== "string" || requested.trim().length === 0) { sendError(response, 400, "bad-root", "root must name the workspace directory"); return }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) { sendError(response, 400, "bad-root", "root is not an existing directory: " + root); return }
  let workspaces
  try { workspaces = listWorkspaces(ctx) } catch (error) { sendError(response, 500, "internal", brief(error)); return }
  if ((await rootAccepted(root, workspaces)) === false) { sendError(response, 400, "unknown-root", "root is not a registered workspace"); return }
  const dir = join(root, INBOX_REL)
  const archive = join(dir, "archive")
  const wantId = typeof parsed.id === "string" ? parsed.id.trim() : ""
  const all = parsed.all === true
  if (wantId === "" && all === false) { sendError(response, 400, "bad-request", "id is required (or all:true)"); return }
  const acked = []
  try {
    mkdirSync(archive, { recursive: true })
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".json") === false) continue
      const id = name.slice(0, -5)
      if (all === false && id !== wantId) continue
      renameSync(join(dir, name), join(archive, name))
      acked.push(id)
    }
  } catch (error) { sendError(response, 500, "internal", brief(error)); return }
  let unreadCount = 0
  try { unreadCount = readdirSync(dir).filter((name) => name.endsWith(".json")).length } catch { unreadCount = 0 }
  appendInstructionAudit(root, { at: nowIso(), text: acked.join(","), actor: "panel", delivery: "ack" })
  sendJson(response, 200, { ok: true, data: { acked, unreadCount } })
}

// ---------------------------------------------------------- decision answer HTTP
//
// 面板回答决策（T-20261114162553）：HTTP 即用户动作，不受子会话写门限制。
// 写入仍走 lib/decisions 的 answerDecision（同一 store 写路径 + 记录 answer.by=user）。

export async function handleDecisionAnswer(ctx, request, response) {
  const method = String(request.method ?? 'POST').toUpperCase()
  if (method !== 'POST') {
    try {
      response.setHeader('allow', 'POST')
    } catch {
      // ignore
    }
    sendError(response, 405, 'method-not-allowed')
    return
  }
  if (!originAllowed(ctx, request)) {
    sendError(response, 403, 'forbidden')
    return
  }
  const body = await readBody(request)
  if (body.tooLarge) {
    sendError(response, 400, 'bad-request', `request body exceeds ${MAX_INIT_BODY_BYTES} bytes`)
    return
  }
  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch (error) {
    sendError(response, 400, 'bad-request', brief(error))
    return
  }
  if (!isPlainObject(parsed)) {
    sendError(response, 400, 'bad-request', 'request body must be a JSON object')
    return
  }
  const requested = parsed.root
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    sendError(response, 400, 'bad-root', 'root must name the workspace directory')
    return
  }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) {
    sendError(response, 400, 'bad-root', `root is not an existing directory: ${root}`)
    return
  }
  let workspaces
  try {
    workspaces = listWorkspaces(ctx)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }
  if ((await rootAccepted(root, workspaces)) === false) {
    sendError(response, 400, 'unknown-root', 'root is neither a registered workspace, inside one, nor a directory with a flow store')
    return
  }
  if ((await hasStoreAsync(root)) === false) {
    sendError(response, 400, 'bad-request', `no flow store in ${root}; run: node bin/flow.mjs init`)
    return
  }
  const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
  if (id === '') {
    sendError(response, 400, 'bad-request', 'id must name a decision')
    return
  }
  const choice = parsed.choice === undefined || parsed.choice === null ? '' : String(parsed.choice).trim()
  if (choice === '') {
    sendError(response, 400, 'bad-request', 'choice is required')
    return
  }
  let loaded
  let current
  try {
    loaded = backendContract.loadContract(root)
    current = decisions.getDecision(root, loaded.contract, id)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }
  if (current === null || current === undefined) {
    sendError(response, 404, 'not-found', `decision ${id} does not exist`)
    return
  }
  if (current.status === 'answered') {
    sendError(response, 409, 'conflict', `decision ${id} is already answered`)
    return
  }
  const expectedRevision = typeof parsed.expectedRevision === 'string' ? parsed.expectedRevision.trim() : ''
  if (expectedRevision !== '') {
    let revision = ''
    try {
      const file = join(root, '.agents', 'decisions', id + '.json')
      revision = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)
    } catch {
      sendError(response, 404, 'not-found', `decision ${id} does not exist`)
      return
    }
    if (revision !== expectedRevision) {
      sendError(response, 409, 'conflict', `decision ${id} revision mismatch; re-read and retry`)
      return
    }
  }
  const options = Array.isArray(current.options) ? current.options : []
  const valid = current.kind === 'approval'
    ? choice === 'approve' || choice === 'reject'
    : current.kind === 'input'
      ? choice !== ''
      : options.some((option) => isPlainObject(option) && option.id === choice)
  if (valid === false) {
    sendError(response, 400, 'bad-request', `choice ${JSON.stringify(choice)} is not valid for decision ${id} (kind=${String(current.kind)})`)
    return
  }
  const gate = typeof parsed.gate === 'string' ? parsed.gate.trim() : ''
  let answered
  try {
    answered = decisions.answerDecision(root, loaded.contract, id, {
      choice,
      ...(gate === '' ? {} : { gate }),
      ...(typeof parsed.note === 'string' && parsed.note.trim() !== '' ? { note: parsed.note.trim() } : {}),
      by: 'user',
    })
  } catch (error) {
    const message = brief(error, 300)
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
    sendError(response, code === 'conflict' ? 409 : 400, code === 'conflict' ? 'conflict' : 'bad-request', message)
    return
  }
  sendJson(response, 200, { ok: true, data: { id: answered.id, status: answered.status, gate: answered.gate ?? null, answer: answered.answer } })
}

// ------------------------------------------------------------------ gate HTTP
//
// The second write on the HTTP surface: toggle one gate's `enabled` flag. Root
// scoping, body limits and same-origin gating are identical to the init
// endpoint; the store is only reached through lib/core.mjs (`updateGate`).

export async function handleGate(ctx, request, response) {
  const method = String(request.method ?? 'POST').toUpperCase()
  if (method !== 'POST') {
    try {
      response.setHeader('allow', 'POST')
    } catch {
      // ignore
    }
    sendError(response, 405, 'method-not-allowed')
    return
  }

  if (!originAllowed(ctx, request)) {
    sendError(response, 403, 'forbidden')
    return
  }

  const body = await readBody(request)
  if (body.tooLarge) {
    sendError(response, 400, 'bad-request', `request body exceeds ${MAX_INIT_BODY_BYTES} bytes`)
    return
  }

  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch (error) {
    sendError(response, 400, 'bad-request', brief(error))
    return
  }
  if (!isPlainObject(parsed)) {
    sendError(response, 400, 'bad-request', 'request body must be a JSON object')
    return
  }

  const requested = parsed.root
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    sendError(response, 400, 'bad-root', 'root must name the workspace directory')
    return
  }
  const root = await canonicalRoot(requested)
  if ((await isDirectory(root)) === false) {
    sendError(response, 400, 'bad-root', `root is not an existing directory: ${root}`)
    return
  }

  let workspaces
  try {
    workspaces = listWorkspaces(ctx)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }
  if ((await rootAccepted(root, workspaces)) === false) {
    sendError(
      response,
      400,
      'unknown-root',
      'root is neither a registered workspace, inside one, nor a directory with a flow store',
    )
    return
  }

  const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
  if (id.length === 0) {
    sendError(response, 400, 'bad-request', 'id must name a gate')
    return
  }
  if (typeof parsed.enabled !== 'boolean') {
    sendError(response, 400, 'bad-request', 'enabled must be a boolean')
    return
  }
  if ((await hasStoreAsync(root)) === false) {
    sendError(response, 400, 'bad-request', `no flow store in ${root}; run: node bin/flow.mjs init`)
    return
  }

  let gate
  try {
    const loaded = backendContract.loadContract(root)
    gate = gates.updateGate(root, loaded.contract, id, { enabled: parsed.enabled })
  } catch (error) {
    sendError(response, 500, 'internal', brief(error, 300))
    return
  }

  sendJson(response, 200, {
    ok: true,
    root,
    gate: {
      id: isPlainObject(gate) && typeof gate.id === 'string' ? gate.id : id,
      enabled: isPlainObject(gate) && typeof gate.enabled === 'boolean' ? gate.enabled : parsed.enabled,
    },
  })
}
