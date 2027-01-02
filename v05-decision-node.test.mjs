import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MODES,
  applyActions,
  createCheckpoint0,
  escalate,
  makeAssistRequest,
  readCorpseLedger,
  readDecisionReceipts,
  rollbackToCheckpoint0,
  selectMode,
  validateAssistResponse,
  writeCorpse,
} from "./decision-node.mjs";
import { canonicalJson, sha256 } from "./contracts.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const future = () => new Date(Date.now() + 60_000).toISOString();
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-v05-"));
const checkpoint = (companion, budget = { ms_left: 1000, tokens_left: 1000, retries_left: 3 }, caps = { editable_context: true, kv_branch: true, lora_hotswap: true, strict_json: true }) => createCheckpoint0({ session_id: "s-1", task_id: "t-1", context_root_hash: "a".repeat(64), budget, capabilities: caps, companion });
const proposal = (cp, mode, id = `decision-${mode}`) => ({ kind: "mode.select", decision_id: id, checkpoint_id: cp.checkpoint_id, mode, context_root_hash: cp.context_root_hash });
const requestFor = (cp, mode = "guarded") => {
  const selected = selectMode(cp, proposal(cp, mode, `decision-${mode}-${Math.random().toString(16).slice(2)}`));
  assert.equal(selected.ok, true);
  return makeAssistRequest({ checkpoint: cp, decision: selected.decision, worldline: { branch_id: "branch-1", snapshot_id: "snap-1", summary: "safe context" }, context_blocks: [{ index: 0, role: "fact", hash: "b".repeat(64), editable: true }], adapters: [{ adapter_id: "adapter-1", purpose: "edit", sha256: "c".repeat(64), bytes: 10, mountable: true }] });
};
const response = (request, actions = [{ op: "retry_with_pivot", pivot: "pivot" }], expires_at = future()) => ({ kind: "assist.response", request_id: request.request_id, decision_id: request.decision_id, actions, expires_at });
const assertLedger = (companion) => {
  const records = readDecisionReceipts(companion);
  let previous = "0".repeat(64);
  for (const record of records) {
    const { receipt_hash, ...body } = record;
    assert.equal(record.prev_receipt_hash, previous);
    assert.equal(receipt_hash, sha256(canonicalJson(body)));
    previous = receipt_hash;
    assert.equal(record.checkpoint_id, records[0].checkpoint_id);
  }
  return records;
};

test("A5.1 legal minimal selection writes receipt and keeps checkpoint hash", () => {
  const dir = fresh(); const cp = checkpoint(dir); const result = selectMode(cp, proposal(cp, "minimal"));
  assert.equal(result.ok, true); assert.equal(result.decision.mode, "minimal"); assert.equal(cp.context_root_hash, "a".repeat(64)); assert.equal(Object.isFrozen(cp), true);
  assert.equal(assertLedger(dir).at(-1).event, "mode.selected");
});

test("A5.2 excluded mode is rejected without checkpoint mutation", () => {
  const dir = fresh(); const cp = checkpoint(dir); const corpse = { mode: "minimal", decision_id: "d-excluded", root_hash: cp.context_root_hash };
  rollbackToCheckpoint0({ checkpoint: cp, corpse, reason: "EDIT_CORRUPTION", companion: dir });
  const before = JSON.stringify(cp); const result = selectMode(cp, proposal(cp, "minimal", "decision-excluded"));
  assert.equal(result.code, "MODE_EXCLUDED"); assert.equal(result.checkpoint_unchanged, true); assert.equal(JSON.stringify(cp), before);
});

test("A5.3 all modes exhausted escalates with MODE_EXHAUSTED", () => {
  const dir = fresh(); const cp = checkpoint(dir);
  for (const mode of MODES) {
    const selected = selectMode(cp, proposal(cp, mode, `decision-${mode}-exhaust`)); assert.equal(selected.ok, true);
    rollbackToCheckpoint0({ checkpoint: cp, corpse: { mode, decision_id: selected.decision.decision_id, root_hash: cp.context_root_hash }, reason: "FAIL", companion: dir });
  }
  const result = selectMode(cp, proposal(cp, "minimal", "decision-fourth")); assert.equal(result.code, "MODE_EXHAUSTED"); assert.equal(result.receipt.failure_code, "MODE_EXHAUSTED");
});

test("A5.4 lora_assist requires lora_hotswap", () => {
  const dir = fresh(); const cp = checkpoint(dir, undefined, { editable_context: true, kv_branch: true, lora_hotswap: false, strict_json: true });
  const result = selectMode(cp, proposal(cp, "lora_assist")); assert.equal(result.code, "CAPABILITY_MISMATCH"); assert.equal(readDecisionReceipts(dir).at(-1).event, "mode.rejected");
});

test("A5.5 invalid block index leaves no applied receipt and rolls back", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = applyActions({ checkpoint: cp, request, response: response(request, [{ op: "drop_blocks", block_indices: [99], snapshot_id: "snap-1" }]), companion: dir });
  assert.equal(result.code, "BLOCK_INDEX_INVALID"); assert.ok(result.corpse); const records = assertLedger(dir); assert.equal(records.at(-1).event, "rollback.completed"); assert.equal(records.some((item) => item.event === "action.applied"), false);
});

test("A5.6 registered adapter with wrong hash is rejected", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = validateAssistResponse(request, response(request, [{ op: "mount_adapter", adapter_id: "adapter-1", sha256: "d".repeat(64) }])); assert.equal(result.code, "ADAPTER_HASH_MISMATCH");
});

test("A5.7 unknown adapter is rejected", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = validateAssistResponse(request, response(request, [{ op: "mount_adapter", adapter_id: "missing" }])); assert.equal(result.code, "ADAPTER_NOT_REGISTERED");
});

test("A5.8 request and decision bindings are checked", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = validateAssistResponse(request, { ...response(request), request_id: "wrong-request" }); assert.equal(result.code, "REQUEST_MISMATCH");
});

test("A5.9 worldline hash tampering is rejected", () => {
  const dir = fresh(); const cp = checkpoint(dir); const original = requestFor(cp); const request = JSON.parse(JSON.stringify(original)); request.worldline.hash = "e".repeat(64); const result = validateAssistResponse(request, response(request)); assert.equal(result.code, "WORLDLINE_HASH_MISMATCH");
});

test("A5.10 expired response is rejected first after binding", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = validateAssistResponse(request, response(request, undefined, new Date(Date.now() - 1_000).toISOString())); assert.equal(result.code, "RESPONSE_EXPIRED");
});

test("A5.11 missing snapshot prevents partial drop_blocks write", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = applyActions({ checkpoint: cp, request, response: response(request, [{ op: "drop_blocks", block_indices: [0], snapshot_id: "missing" }]), companion: dir });
  assert.equal(result.code, "SNAPSHOT_NOT_FOUND"); assert.equal(readDecisionReceipts(dir).some((item) => item.event === "action.applied"), false);
});

test("A5.12 nine actions hit ACTION_LIMIT", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = validateAssistResponse(request, response(request, Array.from({ length: 9 }, () => ({ op: "escalate" })))); assert.equal(result.code, "ACTION_LIMIT");
});

test("A5.13 zero budget escalates after corpse and rollback", () => {
  const dir = fresh(); const cp = checkpoint(dir); const original = requestFor(cp); const request = JSON.parse(JSON.stringify(original)); request.budget = { ms_left: 0, tokens_left: 100, retries_left: 1 }; const result = applyActions({ checkpoint: cp, request, response: response(request), companion: dir });
  assert.equal(result.code, "BUDGET_EXHAUSTED"); assert.equal(result.escalation.event, "escalated"); const records = assertLedger(dir); assert.equal(records.at(-1).event, "escalated");
});

test("A5.14 corpse is redacted, truncated, and indexed read-only", () => {
  const dir = fresh(); const cp = checkpoint(dir); const request = requestFor(cp); const result = applyActions({ checkpoint: cp, request, response: response(request, [{ op: "drop_blocks", block_indices: [99], snapshot_id: "snap-1", password: "secret" }]), companion: dir });
  assert.ok(result.corpse?.body_path); const body = fs.readFileSync(result.corpse.body_path, "utf8"); assert.equal(body.includes("secret"), false); assert.equal(readCorpseLedger(dir).at(-1).read_only, true); assert.equal((fs.statSync(result.corpse.body_path).mode & 0o222) === 0, true);
});

test("A5.15 Windows child process guard remains true and full suite remains importable", async () => {
  const companionSource = fs.readFileSync(path.join(root, "m1-5-companion.mjs"), "utf8"); assert.match(companionSource, /windowsHide:\s*true/);
  const module = await import(pathToFileURL(path.join(root, "bin", "oc.mjs")).href); assert.ok(module);
});

const runOc = (args, opts = {}) => spawnSync(
  process.execPath,
  [path.join(root, "bin", "oc.mjs"), ...args],
  { encoding: "utf8", windowsHide: true, ...opts },
);

const runFh = (args, opts = {}) => spawnSync(
  process.execPath,
  [path.join(root, "hooks", "freehand-adapter.mjs"), ...args],
  { encoding: "utf8", windowsHide: true, ...opts },
);

test("A5.16 multiple checkpoints in same companion maintain single valid receipt chain", () => {
  const dir = fresh();
  const cp1 = checkpoint(dir);
  const cp2 = checkpoint(dir);
  assert.equal(selectMode(cp1, proposal(cp1, "minimal", "decision-multi-1")).ok, true);
  assert.equal(selectMode(cp2, proposal(cp2, "guarded", "decision-multi-2")).ok, true);
  const records = readDecisionReceipts(dir);
  assert.equal(records.length, 4);
  let prev = "0".repeat(64);
  for (const r of records) {
    assert.equal(r.prev_receipt_hash, prev);
    prev = r.receipt_hash;
  }
});

test("A5.17 CLI decide hydrates excluded modes across processes and preserves receipt chain", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const cpFile = path.join(dir, "cp.json");
  fs.writeFileSync(cpFile, JSON.stringify(cp), "utf8");
  const prop1 = path.join(dir, "prop1.json");
  fs.writeFileSync(prop1, JSON.stringify(proposal(cp, "guarded", "decision-cli-1")), "utf8");
  const d1 = runOc(["decide", "--checkpoint", cpFile, "--proposal", prop1, "--companion", dir, "--json"]);
  assert.equal(d1.status, 0, d1.stderr);
  const corpse = writeCorpse({ checkpoint: cp, request: { checkpoint_id: cp.checkpoint_id, decision_id: "decision-cli-1", mode: "guarded", worldline: { hash: cp.context_root_hash } }, response: { kind: "assist.response" }, failure_code: "EDIT_CORRUPTION", companion: dir });
  const rb = runOc(["rollback", "--checkpoint", cp.checkpoint_id, "--corpse", corpse.corpse_id, "--reason", "EDIT_CORRUPTION", "--companion", dir, "--json"]);
  assert.equal(rb.status, 0, rb.stderr);
  const prop2 = path.join(dir, "prop2.json");
  fs.writeFileSync(prop2, JSON.stringify(proposal(cp, "guarded", "decision-cli-2")), "utf8");
  const d2 = runOc(["decide", "--checkpoint", cpFile, "--proposal", prop2, "--companion", dir, "--json"]);
  assert.notEqual(d2.status, 0);
  assert.match(d2.stderr, /MODE_EXCLUDED/);
  const rec = runOc(["receipts", "--companion", dir, "--json"]);
  assert.equal(rec.status, 0, rec.stderr);
});

test("A5.18 CLI escalate requires companion and existing checkpoint; rollback rejects mismatched corpse", () => {
  const dir = fresh();
  const cp1 = checkpoint(dir);
  const cp2 = checkpoint(dir);
  const noComp = runOc(["escalate", "--checkpoint", cp1.checkpoint_id, "--reason", "GIVE_UP", "--json"]);
  assert.notEqual(noComp.status, 0);
  const unknown = runOc(["escalate", "--checkpoint", "checkpoint-unknown-999", "--reason", "GIVE_UP", "--companion", dir, "--json"]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /CHECKPOINT_NOT_FOUND/);
  const corpse = writeCorpse({ checkpoint: cp1, request: { checkpoint_id: cp1.checkpoint_id, decision_id: "decision-mis-1", mode: "minimal", worldline: { hash: cp1.context_root_hash } }, response: { kind: "assist.response" }, failure_code: "FAIL", companion: dir });
  const mismatch = runOc(["rollback", "--checkpoint", cp2.checkpoint_id, "--corpse", corpse.corpse_id, "--reason", "FAIL", "--companion", dir, "--json"]);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /CORPSE_NOT_FOUND/);
});

test("A5.19 pending rollback blocks next selectMode until rollback.completed", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const s1 = selectMode(cp, proposal(cp, "minimal", "decision-gate-1"));
  assert.equal(s1.ok, true);
  const corpse = writeCorpse({ checkpoint: cp, request: { checkpoint_id: cp.checkpoint_id, decision_id: s1.decision.decision_id, mode: "minimal", worldline: { hash: cp.context_root_hash } }, response: { kind: "assist.response" }, failure_code: "FAIL", companion: dir });
  const blocked = selectMode(cp, proposal(cp, "guarded", "decision-gate-2"));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "ROLLBACK_REQUIRED");
  rollbackToCheckpoint0({ checkpoint: cp, corpse, reason: "FAIL", companion: dir });
  const allowed = selectMode(cp, proposal(cp, "guarded", "decision-gate-3"));
  assert.equal(allowed.ok, true);
});

test("A5.20 readCorpseLedger detects tampered ledger flag, edited body, and deleted body", () => {
  const dir1 = fresh();
  const cp1 = checkpoint(dir1);
  const req1 = requestFor(cp1);
  const r1 = applyActions({ checkpoint: cp1, request: req1, response: response(req1, [{ op: "drop_blocks", block_indices: [99], snapshot_id: "snap-1" }]), companion: dir1 });
  assert.ok(r1.corpse);
  const ledgerFile = path.join(dir1, "decision-corpses.jsonl");
  fs.writeFileSync(ledgerFile, fs.readFileSync(ledgerFile, "utf8").replace('"read_only":true', '"read_only":false'), "utf8");
  assert.throws(() => readCorpseLedger(dir1), /LEDGER_CORRUPT/);

  const dir2 = fresh();
  const cp2 = checkpoint(dir2);
  const req2 = requestFor(cp2);
  const r2 = applyActions({ checkpoint: cp2, request: req2, response: response(req2, [{ op: "drop_blocks", block_indices: [99], snapshot_id: "snap-1" }]), companion: dir2 });
  fs.chmodSync(r2.corpse.body_path, 0o644);
  fs.writeFileSync(r2.corpse.body_path, '{"tampered":true}\n', "utf8");
  assert.throws(() => readCorpseLedger(dir2), /LEDGER_CORRUPT/);

  fs.unlinkSync(r2.corpse.body_path);
  assert.throws(() => readCorpseLedger(dir2), /LEDGER_CORRUPT/);
});

test("A5.21 secret value patterns are redacted and oversized corpse body is bounded", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const req = requestFor(cp);
  const huge = Array.from({ length: 500 }, () => ({ op: "retry_with_pivot", note: "Bearer tok_abc123 sk-live-9876543210", authorization: "Bearer raw", cookie: "sid=xyz" }));
  const res = applyActions({ checkpoint: cp, request: req, response: response(req, huge), companion: dir });
  assert.equal(res.code, "ACTION_LIMIT");
  const raw = fs.readFileSync(res.corpse.body_path, "utf8");
  assert.equal(raw.includes("tok_abc123"), false);
  assert.equal(raw.includes("sk-live-9876543210"), false);
  assert.equal(raw.includes("sid=xyz"), false);
  assert.ok(Buffer.byteLength(raw, "utf8") <= 34000);
});

test("A5.22 empty actions and unknown top-level schema keys return SCHEMA_INVALID", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const badProp = selectMode(cp, { ...proposal(cp, "minimal", "decision-extra-1"), evil_extra: true });
  assert.equal(badProp.code, "SCHEMA_INVALID");
  const req = requestFor(cp);
  assert.equal(validateAssistResponse(req, response(req, [])).code, "SCHEMA_INVALID");
  assert.equal(validateAssistResponse(req, { ...response(req), evil_extra: 1 }).code, "SCHEMA_INVALID");
});

test("A5.23 FreeHand wire on_session_end rejects nested cwd before stopping lease and positional pre-bash exits nonzero", () => {
  const base = fresh();
  const biz = path.join(base, "biz");
  const comp = path.join(base, "comp");
  fs.mkdirSync(biz, { recursive: true });
  fs.mkdirSync(comp, { recursive: true });
  const env = { ...process.env, APERTURE_COMPANION: comp };
  const s = runFh([], { env, input: JSON.stringify({ event: "on_session_start", cwd: biz }) });
  assert.equal(s.status, 0, s.stderr);
  const badEnd = runFh([], { env, input: JSON.stringify({ event: "on_session_end", cwd: base }) });
  assert.notEqual(badEnd.status, 0);
  assert.match(badEnd.stderr, /disjoint/i);
  const st = runFh([], { env, input: JSON.stringify({ event: "status_line", cwd: biz }) });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /oc active/);
  const goodEnd = runFh([], { env, input: JSON.stringify({ event: "on_session_end", cwd: biz }) });
  assert.equal(goodEnd.status, 0, goodEnd.stderr);
  const posDeny = runFh(["pre-bash", "--business", biz, "--companion", comp]);
  assert.notEqual(posDeny.status, 0);
  assert.match(posDeny.stderr, /watch-lease-unavailable/);
});

test("A5.24 escalated checkpoint is terminal even if checkpoint file resets excluded_modes across processes (M-1)", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const esc = runOc(["escalate", "--checkpoint", cp.checkpoint_id, "--reason", "MODE_EXHAUSTED", "--companion", dir, "--json"]);
  assert.equal(esc.status, 0, esc.stderr);
  const beforeCount = readDecisionReceipts(dir).length;

  const resetCpFile = path.join(dir, "cp-reset.json");
  fs.writeFileSync(resetCpFile, JSON.stringify({ ...cp, excluded_modes: [] }), "utf8");
  const propFile = path.join(dir, "prop-reset.json");
  fs.writeFileSync(propFile, JSON.stringify(proposal(cp, "minimal", "decision-m1-reset")), "utf8");

  const retry = runOc(["decide", "--checkpoint", resetCpFile, "--proposal", propFile, "--companion", dir, "--json"]);
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /MODE_EXHAUSTED/);
  const afterRecords = readDecisionReceipts(dir);
  assert.equal(afterRecords.length, beforeCount);
  assert.equal(afterRecords.some((r) => r.event === "mode.selected"), false);

  const dir2 = fresh();
  const cp2 = checkpoint(dir2);
  escalate({ checkpoint: cp2, reason: "BUDGET_EXHAUSTED", companion: dir2 });
  const inProc = selectMode(cp2, proposal(cp2, "minimal", "decision-m1-inproc"));
  assert.equal(inProc.ok, false);
  assert.equal(inProc.code, "MODE_EXHAUSTED");
  assert.equal(inProc.receipt, null);
});

test("A5.25 applyActions fails closed after escalate and rejects unknown action-item keys (RFC 5.2)", () => {
  const dir = fresh();
  const cp = checkpoint(dir);
  const req = requestFor(cp);
  const unknownKey = validateAssistResponse(req, response(req, [{ op: "retry_with_pivot", evil_field: 1 }]));
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.code, "SCHEMA_INVALID");

  escalate({ checkpoint: cp, reason: "SEALED", companion: dir });
  const sealed = applyActions({
    checkpoint: cp,
    request: req,
    response: response(req, [{ op: "retry_with_pivot", note: "too late" }]),
    companion: dir,
  });
  assert.equal(sealed.ok, false);
  assert.equal(sealed.code, "MODE_EXHAUSTED");
  assert.equal(sealed.receipt, null);
});
