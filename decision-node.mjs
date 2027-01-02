import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { canonicalJson, sha256 } from "./contracts.mjs";
import { withFileLock } from "./file-lock.mjs";

export const MODES = Object.freeze(["minimal", "guarded", "lora_assist"]);
export const DECISION_LEDGER_FILENAME = "decision-receipts.jsonl";
export const CORPSE_LEDGER_FILENAME = "decision-corpses.jsonl";
const ZERO_HASH = "0".repeat(64);
const POLICY_VERSION = "rfc-0004-v2";
const MAX_CORPSE_TEXT = 4096;
const MAX_CORPSE_ARRAY = 32;
const MAX_CORPSE_BYTES = 32768;
const CHECKPOINT_STATES = new WeakMap();

const SENSITIVE_KEY_TERMS = [
  "secret", "token", "password", "credential", "api_key", "api-key",
  "private_key", "private-key", "system_prompt", "developer_prompt",
  "authorization", "cookie",
];
const SECRET_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /sk-[A-Za-z0-9_-]{8,}/g,
  /ghp_[A-Za-z0-9]{4,}/g,
  /github_pat_[A-Za-z0-9_]{4,}/g,
  /xox[baprs]-[A-Za-z0-9-]{4,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const timestamp = () => new Date().toISOString();

export class DecisionError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = "DecisionError";
    this.code = code;
    Object.assign(this, details);
  }
}

function fail(code, details = {}) { return { ok: false, code, ...details }; }
function companionOf(value) {
  const candidate = typeof value === "string" ? value : value?.companion;
  return candidate ? path.resolve(candidate) : null;
}
function ledgerPath(companion, name) { return companion ? path.join(companion, name) : null; }
function ensureCompanion(companion) {
  if (!companion) return null;
  fs.mkdirSync(companion, { recursive: true });
  return companion;
}
function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return [];
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { throw new DecisionError("LEDGER_CORRUPT"); }
  });
}
function appendJsonl(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${canonicalJson(value)}\n`, "utf8");
}
function blankState(checkpoint) {
  return {
    excluded: new Set(Array.isArray(checkpoint?.excluded_modes) ? checkpoint.excluded_modes : []),
    lastReceipt: checkpoint?.receipt_head || ZERO_HASH,
    lastRollback: true,
    pendingRollback: false,
    exhausted: false,
    createdRoot: null,
    hydrated: false,
    decisions: new Map(),
  };
}
function stateFor(checkpoint) {
  let state = CHECKPOINT_STATES.get(checkpoint);
  if (!state) {
    state = blankState(checkpoint);
    CHECKPOINT_STATES.set(checkpoint, state);
    hydrateState(checkpoint, state);
  }
  return state;
}
function hydrateState(checkpoint, state) {
  if (state.hydrated) return;
  state.hydrated = true;
  const target = companionOf(checkpoint);
  if (!target || !fs.existsSync(ledgerPath(target, DECISION_LEDGER_FILENAME))) return;
  const records = readDecisionReceipts(target);
  const id = checkpoint?.checkpoint_id;
  for (const record of records) {
    if (record.checkpoint_id !== id) continue;
    if (record.event === "checkpoint.created") {
      if (isHash(record.context_root_hash)) state.createdRoot = record.context_root_hash;
    } else if (record.event === "mode.excluded") {
      for (const mode of record.excluded_modes ?? []) if (MODES.includes(mode)) state.excluded.add(mode);
    } else if (record.event === "escalated") {
      state.exhausted = true;
      for (const mode of record.excluded_modes ?? []) if (MODES.includes(mode)) state.excluded.add(mode);
    } else if (record.event === "rollback.completed") {
      state.lastRollback = true;
    }
  }
  state.lastReceipt = records.at(-1)?.receipt_hash ?? ZERO_HASH;
  if (state.createdRoot) state.exhausted = state.exhausted || state.excluded.size >= MODES.length;
  const corpses = readCorpseLedger(target).filter((item) => item.checkpoint_id === id).length;
  const rollbacks = records.filter(
    (record) => record.checkpoint_id === id && record.event === "rollback.completed",
  ).length;
  if (corpses > rollbacks) state.pendingRollback = true;
}
function withLedgerLock(target, fn) {
  if (!target) return fn();
  ensureCompanion(target);
  const lockFile = path.join(target, "decision-receipts.lock");
  return withFileLock(lockFile, fn, {
    staleMs: 10000,
    maxWaitMs: 5000,
    pollMs: 5,
    reentrantKey: lockFile,
    timeoutError: () => new DecisionError("LEDGER_LOCK_TIMEOUT"),
  });
}

function ledgerTailFast(companion) {
  const file = ledgerPath(companion, DECISION_LEDGER_FILENAME);
  if (!file || !fs.existsSync(file)) return ZERO_HASH;
  const stat = fs.statSync(file);
  if (stat.size === 0) return ZERO_HASH;
  const readSize = Math.min(stat.size, 16384);
  const fd = fs.openSync(file, "r");
  let raw;
  try {
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    raw = buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return ZERO_HASH;
  let last;
  try {
    last = JSON.parse(lines[lines.length - 1]);
  } catch {
    const all = readDecisionReceipts(companion);
    return all.at(-1)?.receipt_hash ?? ZERO_HASH;
  }
  const { receipt_hash, ...body } = last ?? {};
  if (!isHash(receipt_hash) || sha256(body) !== receipt_hash) {
    throw new DecisionError("LEDGER_CORRUPT");
  }
  return receipt_hash;
}
function receiptBase(checkpoint, fields = {}) {
  const state = checkpoint ? stateFor(checkpoint) : null;
  return {
    receipt_id: crypto.randomUUID(),
    session_id: checkpoint?.session_id ?? fields.session_id ?? null,
    task_id: checkpoint?.task_id ?? fields.task_id ?? null,
    event: fields.event ?? null,
    timestamp: timestamp(),
    policy_version: POLICY_VERSION,
    decision_id: fields.decision_id ?? null,
    checkpoint_id: checkpoint?.checkpoint_id ?? fields.checkpoint_id ?? null, mode: fields.mode ?? null,
    context_root_hash: fields.context_root_hash ?? checkpoint?.context_root_hash ?? null,
    excluded_modes: [...(fields.excluded_modes ?? state?.excluded ?? [])],
    worldline_before: fields.worldline_before ?? null,
    worldline_after: fields.worldline_after ?? null,
    action: fields.action ?? null,
    adapter_sha256: fields.adapter_sha256 ?? null,
    result: fields.result ?? null,
    failure_code: fields.failure_code ?? null,
    prev_receipt_hash: fields.prev_receipt_hash ?? state?.lastReceipt ?? ZERO_HASH,
  };
}
function writeReceipt(checkpoint, fields = {}, companion = null) {
  const target = companionOf(companion) ?? companionOf(checkpoint);
  return withLedgerLock(target, () => {
    const base = receiptBase(checkpoint, fields);
    if (target) base.prev_receipt_hash = ledgerTailFast(ensureCompanion(target));
    const record = { ...base, receipt_hash: sha256(base) };
    appendJsonl(ledgerPath(ensureCompanion(target), DECISION_LEDGER_FILENAME), record);
    if (checkpoint) stateFor(checkpoint).lastReceipt = record.receipt_hash;
    return clone(record);
  });
}
function freezeDeep(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}
function normalizeCapabilities(raw = {}) {
  return {
    editable_context: Boolean(raw.editable_context),
    kv_branch: Boolean(raw.kv_branch),
    lora_hotswap: Boolean(raw.lora_hotswap),
    strict_json: Boolean(raw.strict_json),
  };
}

export function createCheckpoint0({
  session_id, task_id, context_root_hash, budget, capabilities, companion,
  excluded_modes = [], checkpoint_id = `checkpoint-${crypto.randomUUID()}`, created_at = timestamp(),
} = {}) {
  if (!session_id || !task_id || !isHash(context_root_hash)) throw new DecisionError("SCHEMA_INVALID");
  if (!budget || !Number.isInteger(budget.ms_left) || !Number.isInteger(budget.tokens_left)
      || !Number.isInteger(budget.retries_left)) throw new DecisionError("SCHEMA_INVALID");
  if (!capabilities || typeof capabilities !== "object") throw new DecisionError("SCHEMA_INVALID");
  const checkpoint = {
    checkpoint_id: String(checkpoint_id), session_id: String(session_id), task_id: String(task_id),
    context_root_hash, created_at, budget: clone(budget), capabilities: normalizeCapabilities(capabilities),
    excluded_modes: [...new Set(excluded_modes.filter((mode) => MODES.includes(mode)))],
    receipt_head: ZERO_HASH, companion: companionOf(companion),
  };
  const target = companionOf(companion);
  return withLedgerLock(target, () => {
    if (target && readDecisionReceipts(target).some((rec) => rec.checkpoint_id === checkpoint.checkpoint_id)) {
      throw new DecisionError("CHECKPOINT_EXISTS");
    }
    const frozen = freezeDeep(checkpoint);
    const seeded = blankState(frozen);
    seeded.lastReceipt = ZERO_HASH;
    seeded.hydrated = true;
    CHECKPOINT_STATES.set(frozen, seeded);
    const receipt = writeReceipt(frozen, {
      event: "checkpoint.created", result: "ok", context_root_hash: frozen.context_root_hash,
    }, companion);
    if (companion) {
      const next = freezeDeep({ ...frozen, receipt_head: receipt.receipt_hash });
      CHECKPOINT_STATES.set(next, seeded);
      seeded.lastReceipt = receipt.receipt_hash;
      return next;
    }
    return frozen;
  });
}
const PROPOSAL_FIELDS = new Set([
  "kind", "decision_id", "checkpoint_id", "mode", "context_root_hash", "reason", "expected_capabilities",
]);
const RESPONSE_FIELDS = new Set([
  "kind", "request_id", "decision_id", "checkpoint_id", "mode", "worldline_hash", "actions", "expires_at",
]);
const hasUnknownKeys = (value, allowed) => Object.keys(value).some((key) => !allowed.has(key));
function modeProposalValid(proposal) {
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) return false;
  if (hasUnknownKeys(proposal, PROPOSAL_FIELDS)) return false;
  if (!["mode.select", "mode.select-v1"].includes(proposal.kind)) return false;
  if (typeof proposal.decision_id !== "string" || proposal.decision_id.length < 8) return false;
  if (typeof proposal.checkpoint_id !== "string" || !MODES.includes(proposal.mode)) return false;
  if (!isHash(proposal.context_root_hash)) return false;
  if (proposal.reason !== undefined
      && (typeof proposal.reason !== "string" || proposal.reason.length > 1000)) return false;
  if (proposal.expected_capabilities !== undefined && (!Array.isArray(proposal.expected_capabilities)
      || proposal.expected_capabilities.some((x) => !["editable_context", "kv_branch", "lora_hotswap", "strict_json"]
        .includes(x)))) return false;
  return true;
}
export function rejectExcludedMode(checkpoint, proposal) {
  const state = stateFor(checkpoint);
  const receipt = writeReceipt(checkpoint, {
    event: "mode.rejected", decision_id: proposal?.decision_id ?? null, mode: proposal?.mode ?? null,
    excluded_modes: [...state.excluded], failure_code: "MODE_EXCLUDED", result: "rejected",
  });
  return fail("MODE_EXCLUDED", {
    remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true, receipt,
  });
}
export function selectMode(checkpoint, proposal) {
  const state = stateFor(checkpoint);
  if (!modeProposalValid(proposal)) return fail("SCHEMA_INVALID", {
    remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true,
  });
  if (proposal.checkpoint_id !== checkpoint.checkpoint_id
      || proposal.context_root_hash !== checkpoint.context_root_hash) return fail("SCHEMA_INVALID", {
    remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true,
  });
  if (state.createdRoot && state.createdRoot !== checkpoint.context_root_hash) return fail("WORLDLINE_HASH_MISMATCH", {
    remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true,
  });
  if (state.pendingRollback) return fail("ROLLBACK_REQUIRED", {
    remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true,
  });
  if (state.exhausted) {
    return fail("MODE_EXHAUSTED", { remaining_modes: [], checkpoint_unchanged: true, receipt: null });
  }
  if (state.excluded.size >= MODES.length) {
    const receipt = escalate({
      checkpoint, reason: "MODE_EXHAUSTED", last_receipt_hash: state.lastReceipt, companion: checkpoint.companion,
    });
    state.exhausted = true;
    return fail("MODE_EXHAUSTED", { remaining_modes: [], checkpoint_unchanged: true, receipt });
  }
  if (state.excluded.has(proposal.mode)) return rejectExcludedMode(checkpoint, proposal);
  const expected = proposal.expected_capabilities ?? [];
  if (expected.some((capability) => checkpoint.capabilities[capability] !== true)
      || (proposal.mode === "lora_assist" && checkpoint.capabilities.lora_hotswap !== true)) {
    const receipt = writeReceipt(checkpoint, {
      event: "mode.rejected", decision_id: proposal.decision_id, mode: proposal.mode,
      failure_code: "CAPABILITY_MISMATCH", result: "rejected",
    });
    return fail("CAPABILITY_MISMATCH", {
      remaining_modes: MODES.filter((mode) => !state.excluded.has(mode)), checkpoint_unchanged: true, receipt,
    });
  }
  const decision = freezeDeep({
    kind: "mode.decision", decision_id: proposal.decision_id, checkpoint_id: checkpoint.checkpoint_id,
    context_root_hash: checkpoint.context_root_hash, mode: proposal.mode, reason: proposal.reason ?? null,
    expected_capabilities: [...expected],
  });
  state.decisions.set(decision.decision_id, decision); state.lastRollback = false;
  const receipt = writeReceipt(checkpoint, {
    event: "mode.selected", decision_id: decision.decision_id, mode: decision.mode, result: "selected",
  });
  return { ok: true, decision, receipt };
}
function worldlineHash(worldline) { const { hash: ignored, ...body } = worldline ?? {}; return sha256(body); }
export function makeAssistRequest({
  checkpoint, decision, penalty_level = 0, worldline = {}, context_blocks = [], adapters = [], budget,
} = {}) {
  if (!checkpoint || !decision || decision.checkpoint_id !== checkpoint.checkpoint_id) {
    throw new DecisionError("REQUEST_MISMATCH");
  }
  if (stateFor(checkpoint).exhausted) throw new DecisionError("MODE_EXHAUSTED");
  const line = { ...clone(worldline) }; line.hash = line.hash && isHash(line.hash) ? line.hash : worldlineHash(line);
  const request = {
    kind: "assist.request", request_id: `request-${crypto.randomUUID()}`, decision_id: decision.decision_id,
    checkpoint_id: checkpoint.checkpoint_id, mode: decision.mode === "minimal" ? "guarded" : decision.mode,
    penalty_level, worldline: line, context_blocks: clone(context_blocks), adapters: clone(adapters),
    budget: clone(budget ?? checkpoint.budget), receipt_head: stateFor(checkpoint).lastReceipt,
    snapshots: clone(worldline.snapshots ?? []),
  };
  const receipt = writeReceipt(checkpoint, {
    event: "assist.requested", decision_id: decision.decision_id, mode: request.mode,
    worldline_before: line.hash, result: "requested",
  });
  request.receipt_head = receipt.receipt_hash; return freezeDeep(request);
}
const ACTION_FIELDS = new Set([
  "op", "block_indices", "snapshot_id", "adapter_id", "sha256",
  "reason", "summary", "note", "pivot", "facts", "target", "replay_command", "max_tokens",
]);
function responseSchemaValid(response) {
  return response && typeof response === "object" && !Array.isArray(response)
    && !hasUnknownKeys(response, RESPONSE_FIELDS)
    && ["assist.response", "assist.response-v1"].includes(response.kind)
    && typeof response.request_id === "string" && typeof response.decision_id === "string"
    && Array.isArray(response.actions) && response.actions.length >= 1 && typeof response.expires_at === "string"
    && !Number.isNaN(Date.parse(response.expires_at))
    && response.actions.every((action) => action && typeof action === "object" && !Array.isArray(action)
      && ["drop_blocks", "condense_facts", "rollback_to", "retry_with_pivot", "mount_adapter", "escalate"]
        .includes(action.op));
}
function snapshotIds(request) {
  const values = new Set();
  if (request?.worldline?.snapshot_id) values.add(request.worldline.snapshot_id);
  for (const item of Array.isArray(request?.snapshots) ? request.snapshots : Object.keys(request?.snapshots ?? {})) {
    values.add(typeof item === "string" ? item : item?.snapshot_id);
  }
  return values;
}
export function validateAssistResponse(request, response) {
  if (!responseSchemaValid(response)) return fail("SCHEMA_INVALID");
  if (response.request_id !== request?.request_id || response.decision_id !== request?.decision_id
      || (response.checkpoint_id && response.checkpoint_id !== request?.checkpoint_id)) return fail("REQUEST_MISMATCH");
  if (Date.parse(response.expires_at) <= Date.now()) return fail("RESPONSE_EXPIRED");
  const expectedWorldline = worldlineHash(request?.worldline);
  if (!isHash(request?.worldline?.hash) || request.worldline.hash !== expectedWorldline
      || (response.worldline_hash && response.worldline_hash !== request.worldline.hash)) {
    return fail("WORLDLINE_HASH_MISMATCH");
  }
  const blocks = new Set((request?.context_blocks ?? []).map((block) => block?.index).filter(Number.isInteger));
  for (let i = 0; i < response.actions.length; i += 1) {
    const action = response.actions[i];
    if (action.block_indices !== undefined && (!Array.isArray(action.block_indices)
        || action.block_indices.some((index) => !Number.isInteger(index) || !blocks.has(index)))) {
      return fail("BLOCK_INDEX_INVALID", { action_index: i });
    }
  }
  const snapshots = snapshotIds(request);
  for (let i = 0; i < response.actions.length; i += 1) {
    const action = response.actions[i];
    if ((action.op === "drop_blocks" || action.op === "rollback_to")
        && (!action.snapshot_id || !snapshots.has(action.snapshot_id))) {
      return fail("SNAPSHOT_NOT_FOUND", { action_index: i });
    }
  }
  const adapters = new Map((request?.adapters ?? []).map((adapter) => [adapter.adapter_id, adapter]));
  for (let i = 0; i < response.actions.length; i += 1) {
    const action = response.actions[i]; if (action.op !== "mount_adapter") continue;
    const adapter = adapters.get(action.adapter_id);
    if (!adapter) return fail("ADAPTER_NOT_REGISTERED", { action_index: i });
    if (action.sha256 && action.sha256 !== adapter.sha256) return fail("ADAPTER_HASH_MISMATCH", { action_index: i });
    if (adapter.mountable === false) return fail("CAPABILITY_MISMATCH", { action_index: i });
    if (!isHash(adapter.sha256)) return fail("ADAPTER_HASH_MISMATCH", { action_index: i });
  }
  if (response.actions.length > 8) return fail("ACTION_LIMIT");
  for (let i = 0; i < response.actions.length; i += 1) {
    if (hasUnknownKeys(response.actions[i], ACTION_FIELDS)) {
      return fail("SCHEMA_INVALID", { action_index: i });
    }
  }
  const budget = request?.budget ?? {};
  if (!Number.isFinite(budget.ms_left) || budget.ms_left <= 0
      || !Number.isFinite(budget.tokens_left) || budget.tokens_left <= 0
      || !Number.isInteger(budget.retries_left) || budget.retries_left < 0) {
    return fail("BUDGET_EXHAUSTED");
  }
  return { ok: true, actions: clone(response.actions) };
}
function redactString(value) {
  let out = value;
  for (const pattern of SECRET_VALUE_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out.length > MAX_CORPSE_TEXT ? `${out.slice(0, MAX_CORPSE_TEXT)}...[truncated]` : out;
}
function redact(value, seen = new Set()) {
  if (typeof value === "string") return redactString(value);
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
  }
  if (Array.isArray(value)) {
    const capped = value.slice(0, MAX_CORPSE_ARRAY).map((item) => redact(item, seen));
    if (value.length > MAX_CORPSE_ARRAY) capped.push({ _truncated_items: value.length - MAX_CORPSE_ARRAY });
    seen.delete(value);
    return capped;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [name, child] of Object.entries(value)) {
      const lowerName = name.toLowerCase();
      const sensitiveName = SENSITIVE_KEY_TERMS.some((term) => lowerName.includes(term));
      out[name] = sensitiveName ? "[redacted]" : redact(child, seen);
    }
    seen.delete(value);
    return out;
  }
  return value;
}
function boundBody(body) {
  const redacted = redact(body);
  if (canonicalJson(redacted).length <= MAX_CORPSE_BYTES) return redacted;
  return {
    failure_code: body?.failure_code ?? null,
    checkpoint: body?.checkpoint ?? null,
    _truncated: true,
    note: "corpse body exceeded byte budget",
  };
}
function writeCorpse({ checkpoint, request, response, failure_code, action_index = null, companion } = {}) {
  const target = companionOf(companion) ?? companionOf(checkpoint);
  return withLedgerLock(target, () => {
    const corpse_id = `corpse-${crypto.randomUUID()}`;
    const state = stateFor(checkpoint);
    const body = boundBody({ checkpoint: checkpoint?.checkpoint_id, request, response, failure_code, action_index });
    let bodyFile = null;
    let outputHash;
    if (target) {
      ensureCompanion(target);
      const bodyDir = path.join(target, "corpses", corpse_id);
      fs.mkdirSync(bodyDir, { recursive: true }); bodyFile = path.join(bodyDir, "body.json");
      const bodyText = `${JSON.stringify(body, null, 2)}\n`;
      fs.writeFileSync(bodyFile, bodyText, "utf8");
      try { fs.chmodSync(bodyFile, 0o444); } catch { /* host ACLs */ }
      outputHash = sha256(fs.readFileSync(bodyFile));
    } else {
      outputHash = sha256(body);
    }
    const receiptHead = target ? ledgerTailFast(ensureCompanion(target)) : state.lastReceipt;
    const corpse = {
      corpse_id, checkpoint_id: checkpoint?.checkpoint_id ?? request?.checkpoint_id ?? null,
      decision_id: request?.decision_id ?? null, mode: request?.mode ?? null,
      branch_id: request?.worldline?.branch_id ?? null, snapshot_id: request?.worldline?.snapshot_id ?? null,
      root_hash: request?.worldline?.hash ?? checkpoint?.context_root_hash ?? null,
      output_hash: outputHash, trigger_codes: [failure_code], created_at: timestamp(), read_only: true,
      receipt_head: receiptHead,
    };
    corpse.receipt_hash = sha256(corpse);
    if (target) appendJsonl(ledgerPath(target, CORPSE_LEDGER_FILENAME), corpse);
    state.pendingRollback = true;
    return clone({ ...corpse, body_path: bodyFile });
  });
}
function failureResult({ checkpoint, request, response, validation, companion }) {
  const corpse = writeCorpse({
    checkpoint, request, response, failure_code: validation.code,
    action_index: validation.action_index, companion,
  });
  if (validation.code === "BUDGET_EXHAUSTED") {
    const rollback = rollbackToCheckpoint0({ checkpoint, corpse, reason: validation.code, companion });
    const escalation = escalate({
      checkpoint, reason: validation.code, last_receipt_hash: rollback.receipt_hash, companion,
    });
    return { ...validation, corpse, rollback, escalation };
  }
  const rollback = rollbackToCheckpoint0({ checkpoint, corpse, reason: validation.code, companion });
  return { ...validation, corpse, rollback };
}
export function applyActions({ request, response, checkpoint, companion } = {}) {
  if (checkpoint && stateFor(checkpoint).exhausted) {
    return fail("MODE_EXHAUSTED", { checkpoint_unchanged: true, receipt: null });
  }
  const validation = validateAssistResponse(request, response);
  if (!validation.ok) return failureResult({ checkpoint, request, response, validation, companion });
  const receipt = writeReceipt(checkpoint, {
    event: "assist.validated", decision_id: request.decision_id, mode: request.mode, result: "validated",
  }, companion);
  const applied = [];
  for (const action of validation.actions) {
    if (action.op === "escalate") applied.push({ ...action, result: "escalate" });
    else {
      applied.push({ ...action, result: "applied" });
      writeReceipt(checkpoint, {
        event: "action.applied", decision_id: request.decision_id, mode: request.mode,
        action: action.op, adapter_sha256: action.sha256 ?? null, result: "applied",
      }, companion);
    }
  }
  stateFor(checkpoint).lastRollback = false; return { ok: true, actions: applied, receipt };
}
export function rollbackToCheckpoint0({ checkpoint, corpse, reason, companion } = {}) {
  if (typeof corpse === "string") {
    corpse = readCorpseLedger(companionOf(companion) ?? companionOf(checkpoint))
      .find((item) => item.corpse_id === corpse);
  }
  if (!checkpoint || !corpse) throw new DecisionError("SNAPSHOT_NOT_FOUND");
  const state = stateFor(checkpoint);
  if (state.exhausted) throw new DecisionError("MODE_EXHAUSTED");
  const mode = corpse.mode ?? null;
  if (mode && MODES.includes(mode)) state.excluded.add(mode);
  const excluded = [...state.excluded];
  const excludedReceipt = writeReceipt(checkpoint, {
    event: "mode.excluded", decision_id: corpse.decision_id, mode, excluded_modes: excluded,
    failure_code: reason, result: "excluded",
  }, companion);
  const receipt = writeReceipt(checkpoint, {
    event: "rollback.completed", decision_id: corpse.decision_id, mode, excluded_modes: excluded,
    failure_code: reason, result: "rolled_back", worldline_before: corpse.root_hash,
    worldline_after: checkpoint.context_root_hash,
  }, companion);
  state.lastRollback = true; state.pendingRollback = false;
  return { ...clone(receipt), excluded_modes: excluded, excluded_receipt: excludedReceipt };
}
export function escalate({ checkpoint, reason, last_receipt_hash, replay_command, companion } = {}) {
  const record = writeReceipt(checkpoint, {
    event: "escalated", failure_code: reason, result: "escalate", prev_receipt_hash: last_receipt_hash,
    action: replay_command ? { replay_command } : null,
  }, companion);
  if (checkpoint) stateFor(checkpoint).exhausted = true;
  return clone(record);
}
export function readDecisionReceipts(companion) {
  const records = readJsonl(ledgerPath(companionOf(companion), DECISION_LEDGER_FILENAME)); let previous = ZERO_HASH;
  for (const record of records) {
    const { receipt_hash, ...body } = record;
    if (!isHash(receipt_hash) || record.prev_receipt_hash !== previous || sha256(body) !== receipt_hash) {
      throw new DecisionError("LEDGER_CORRUPT");
    }
    previous = receipt_hash;
  }
  return clone(records);
}
export function readCorpseLedger(companion) {
  const dir = companionOf(companion);
  const records = readJsonl(ledgerPath(dir, CORPSE_LEDGER_FILENAME));
  for (const record of records) {
    const { receipt_hash, ...body } = record;
    if (!isHash(receipt_hash) || sha256(body) !== receipt_hash
        || record.read_only !== true || !isHash(record.output_hash)) {
      throw new DecisionError("LEDGER_CORRUPT");
    }
    if (!dir) continue;
    const cid = String(record.corpse_id ?? "");
    if (!/^corpse-[0-9a-f-]+$/i.test(cid)) throw new DecisionError("LEDGER_CORRUPT");
    const corpsesRoot = path.resolve(dir, "corpses");
    const bodyFile = path.resolve(corpsesRoot, cid, "body.json");
    const rel = path.relative(corpsesRoot, bodyFile);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new DecisionError("LEDGER_CORRUPT");
    if (!fs.existsSync(bodyFile)) throw new DecisionError("LEDGER_CORRUPT");
    let bytes;
    try { bytes = fs.readFileSync(bodyFile); } catch { throw new DecisionError("LEDGER_CORRUPT"); }
    if (sha256(bytes) !== record.output_hash) throw new DecisionError("LEDGER_CORRUPT");
  }
  return clone(records);
}
export { writeCorpse };
