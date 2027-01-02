import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { assemble } from "./assembly.mjs";
import { sha256 } from "./contracts.mjs";
import {
  applyActions,
  createCheckpoint0,
  escalate,
  makeAssistRequest,
  readCorpseLedger,
  rollbackToCheckpoint0,
  selectMode,
  validateAssistResponse,
  writeCorpse,
} from "./decision-node.mjs";
import { readIngestSegments } from "./cli/state.mjs";
import { withFileLock } from "./file-lock.mjs";
import { isSensitiveTarget } from "./m2-policy.mjs";
import {
  assembleAcrossVaults,
  discoverVaultDescriptor,
  discoverVaultRegistry,
  gatherVaultPacketsReadOnly,
} from "./vault-discovery.mjs";
import {
  proposeRoute,
  returnPointer,
  scopeAllowed,
  validateReturnPointer,
  validateRouteProposal,
  vaultDescriptor,
  vaultRegistry,
} from "./vault-routing.mjs";

const MCP = path.join(process.cwd(), "bin", "aperture-mcp.mjs");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeReg() {
  const base = (id, kind, dims, parent = null) => vaultDescriptor({
    vault_id: id,
    root: `C:/eval-vaults/${id}`,
    kind,
    dimensions: dims,
    status: "active",
    capabilities: ["read"],
    git: { repo: id, head: `head-${id}`, clean: true, dirty_count: 0 },
    scope: `scope:sec:${id}`,
    epoch: 3,
    trust: id === "home" ? "ring0_local" : "ring1_workspace",
    source_hash: `src-${id}`,
    parent_vault_id: parent,
  });
  return vaultRegistry([
    base("home", "home", { role: "home" }),
    base("proj", "project", { role: "proj" }, "home"),
  ]);
}

test("P0-1: forged bare RouteCommit is rejected by assemble hard gate", () => {
  const registry = makeReg();
  const forged = {
    status: "committed",
    transition: { from_vault_id: "home", to_vault_id: "proj", route: ["home", "proj"] },
  };
  const out = assemble({
    packets: [{ packet_id: "pk1", slot: "evidence", vault_id: "proj", content: "secret", epoch: 3, trust: "ring1_workspace" }],
    epoch: 3,
    registry,
    currentVaultId: "home",
    routeTransition: forged,
    revokedRouteIds: ["route_real"],
  });
  assert.notEqual(out.route.status, "active");
  assert.equal(out.route.status, "degraded_home");
  assert.deepEqual(out.frame, []);
  assert.ok(out.route.reasons.includes("missing-proposal-id"));
  assert.ok(out.route.reasons.includes("missing-proposal-hash"));
  assert.ok(out.route.reasons.includes("registry-hash-mismatch"));
  assert.ok(out.route.reasons.includes("missing-epoch"));
  assert.ok(out.route.reasons.includes("missing-return-pointer"));
});

test("P0-2: readCorpseLedger rejects path traversal corpse_id", () => {
  const dir = tempDir("ocerina-sec-corpse-");
  const escapedDir = path.join(dir, "outside");
  fs.mkdirSync(escapedDir, { recursive: true });
  const targetFile = path.join(escapedDir, "body.json");
  fs.writeFileSync(targetFile, '{"stolen":true}\n', "utf8");
  const comp = path.join(dir, "comp");
  fs.mkdirSync(path.join(comp, "corpses"), { recursive: true });
  const record = {
    corpse_id: "../../outside",
    checkpoint_id: "cp-1",
    decision_id: "dec-1",
    mode: "guarded",
    branch_id: null,
    snapshot_id: null,
    root_hash: HASH_A,
    output_hash: sha256(fs.readFileSync(targetFile)),
    trigger_codes: ["FAIL"],
    created_at: new Date().toISOString(),
    read_only: true,
    receipt_head: "0".repeat(64),
  };
  record.receipt_hash = sha256(record);
  fs.writeFileSync(path.join(comp, "decision-corpses.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  assert.throws(() => readCorpseLedger(comp), /LEDGER_CORRUPT/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P0-3 & P1-7 & P1-8: checkpoint reuse, missing budget, post-escalate APIs, and circular redact", () => {
  const dir = tempDir("ocerina-sec-dec-");
  const cp = createCheckpoint0({
    checkpoint_id: "cp-fixed-1",
    session_id: "s1",
    task_id: "t1",
    context_root_hash: HASH_A,
    budget: { ms_left: 1000, tokens_left: 500, retries_left: 1 },
    capabilities: { editable_context: true, kv_branch: true, lora_hotswap: false, strict_json: true },
    companion: dir,
  });
  assert.throws(() => createCheckpoint0({
    checkpoint_id: "cp-fixed-1",
    session_id: "s1",
    task_id: "t1",
    context_root_hash: HASH_A,
    budget: { ms_left: 1000, tokens_left: 500, retries_left: 1 },
    capabilities: { editable_context: true },
    companion: dir,
  }), /CHECKPOINT_EXISTS/);

  const dec = selectMode(cp, {
    kind: "mode.select",
    decision_id: "decision-sec-1",
    checkpoint_id: cp.checkpoint_id,
    mode: "guarded",
    context_root_hash: HASH_A,
  });
  assert.equal(dec.ok, true);
  const req = makeAssistRequest({
    checkpoint: cp,
    decision: dec.decision,
    worldline: { branch_id: "sec-b", snapshot_id: "sec-s" },
    context_blocks: [{ index: 0, role: "fact", hash: HASH_B, editable: true }],
  });
  const emptyBudgetReq = { ...req, budget: {} };
  const validResp = {
    kind: "assist.response",
    request_id: req.request_id,
    decision_id: req.decision_id,
    checkpoint_id: cp.checkpoint_id,
    mode: "guarded",
    worldline_hash: req.worldline.hash,
    actions: [{ op: "retry_with_pivot", pivot: "p1" }],
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  assert.equal(validateAssistResponse(emptyBudgetReq, validResp).code, "BUDGET_EXHAUSTED");

  // Circular object in writeCorpse must not stack-overflow
  const circular = { note: "ok" };
  circular.self = circular;
  const corpse = writeCorpse({
    checkpoint: cp,
    request: { checkpoint_id: cp.checkpoint_id, decision_id: dec.decision.decision_id, mode: "guarded", worldline: { hash: HASH_B } },
    response: circular,
    failure_code: "FAIL",
    companion: dir,
  });
  assert.ok(corpse.corpse_id.startsWith("corpse-"));
  rollbackToCheckpoint0({ checkpoint: cp, corpse, reason: "FAIL", companion: dir });

  // Escalate makes checkpoint terminal for makeAssistRequest, applyActions, and rollbackToCheckpoint0
  escalate({ checkpoint: cp, reason: "MODE_EXHAUSTED", companion: dir });
  assert.throws(() => makeAssistRequest({ checkpoint: cp, decision: dec.decision }), /MODE_EXHAUSTED/);
  assert.throws(() => rollbackToCheckpoint0({ checkpoint: cp, corpse, reason: "FAIL", companion: dir }), /MODE_EXHAUSTED/);
  assert.equal(applyActions({ checkpoint: cp, request: req, response: validResp, companion: dir }).code, "MODE_EXHAUSTED");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P1-4 & P2-9 & P2-10 & P2-15: proposal/pointer gates, empty scopes, 1-hop target mismatch, __proto__", () => {
  const registry = makeReg();
  const prop = proposeRoute({ registry, currentVaultId: "home", dimensions: { role: "proj" }, epoch: 3 });

  // Non-array permissions/side_effects fail reference-only-violation
  const evilBody = { ...prop, permissions: { write: true }, side_effects: "exec" };
  delete evilBody.proposal_hash;
  const evilProp = { ...evilBody, proposal_hash: sha256(evilBody) };
  const evilVal = validateRouteProposal(evilProp, { registry, currentVaultId: "home", epoch: 3 });
  assert.equal(evilVal.status, "rejected");
  assert.ok(evilVal.reasons.includes("reference-only-violation"));

  // Missing registry_hash on proposal is rejected
  const noHashBody = { ...prop };
  delete noHashBody.proposal_hash;
  delete noHashBody.registry_hash;
  const noHashProp = { ...noHashBody, proposal_hash: sha256(noHashBody) };
  const noHashVal = validateRouteProposal(noHashProp, { registry, currentVaultId: "home", epoch: 3 });
  assert.equal(noHashVal.status, "rejected");
  assert.ok(noHashVal.reasons.includes("registry-hash-mismatch"));

  // Missing registry_hash on return pointer is rejected
  const ptrNoHash = returnPointer({ fromVaultId: "proj", toVaultId: "home", routeId: prop.proposal_id });
  const ptrVal = validateReturnPointer(ptrNoHash, { registry, epoch: 3 });
  assert.equal(ptrVal.status, "rejected");
  assert.ok(ptrVal.reasons.includes("registry-hash-mismatch"));

  // Explicit empty allowedScopes fails closed
  assert.equal(scopeAllowed("scope:sec:proj", []), false);
  assert.equal(scopeAllowed("scope:sec:proj", null), true);

  // Single-element route with mismatched target_vault_id is rejected
  const mismatchBody = { ...prop, route: ["home"], hops: 0, target_vault_id: "proj" };
  delete mismatchBody.proposal_hash;
  const mismatchProp = { ...mismatchBody, proposal_hash: sha256(mismatchBody) };
  const mismatchVal = validateRouteProposal(mismatchProp, { registry, currentVaultId: "home", epoch: 3 });
  assert.equal(mismatchVal.status, "rejected");
  assert.ok(mismatchVal.reasons.includes("target-route-mismatch"));

  // Prototype pollution key in dimensions is rejected
  const protoDims = JSON.parse('{"__proto__":"evil"}');
  assert.throws(() => vaultDescriptor({
    vault_id: "bad", root: "C:/eval-vaults/bad", kind: "project", dimensions: protoDims,
    status: "active", capabilities: ["read"], git: { repo: "bad", head: "h" },
    scope: "scope:bad", epoch: 1, trust: "ring1_workspace", source_hash: "s",
  }), /forbids prototype key/);
});

test("P1-5: file-lock owner verification, Windows case re-entrancy, and stale recovery", () => {
  const dir = tempDir("ocerina-sec-lock-");
  const lockFile = path.join(dir, "test.lock");
  let innerRan = false;
  withFileLock(lockFile, () => {
    const altCase = process.platform === "win32" ? lockFile.toUpperCase() : lockFile;
    withFileLock(altCase, () => { innerRan = true; }, { reentrantKey: altCase, maxWaitMs: 500 });
  }, { reentrantKey: lockFile, maxWaitMs: 500 });
  assert.equal(innerRan, true);
  assert.equal(fs.existsSync(lockFile), false);

  // Stale lock is atomically reclaimed
  fs.writeFileSync(lockFile, "999999:0:stale\n", "utf8");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockFile, old, old);
  let recovered = false;
  withFileLock(lockFile, () => { recovered = true; }, { staleMs: 1000, maxWaitMs: 1000 });
  assert.equal(recovered, true);
  assert.equal(fs.existsSync(lockFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P1-6 & P2-11 & P2-12: tombstones persist past 500 lines, unsafe ingest paths fail closed, sensitive roots blocked", () => {
  const dir = tempDir("ocerina-sec-disc-");
  const biz = path.join(dir, "biz");
  const comp = path.join(dir, "comp");
  fs.mkdirSync(biz, { recursive: true });
  fs.mkdirSync(comp, { recursive: true });
  fs.writeFileSync(path.join(biz, "secret-note.md"), "tombstone_needle FORGOTTEN_BODY_999\n", "utf8");
  fs.writeFileSync(path.join(biz, "public.md"), "tombstone_needle PUBLIC_BODY_111\n", "utf8");

  // Write 1 forget tombstone followed by 520 keep records (> MAX_INGEST_LINES=500)
  const forgetKey = `path:${path.normalize(path.join(biz, "secret-note.md")).toLowerCase()}`;
  const lines = [JSON.stringify({ action: "forget", ref: "secret-note.md", key: forgetKey })];
  for (let i = 0; i < 520; i += 1) {
    lines.push(JSON.stringify({ action: "keep", ref: `dummy-${i}.md`, key: `ref:dummy-${i}.md` }));
  }
  fs.writeFileSync(path.join(comp, "generic-pins.jsonl"), `${lines.join("\n")}\n`, "utf8");
  // Also plant a malicious path traversal segment in ingest-hook.jsonl
  fs.writeFileSync(path.join(comp, "ingest-hook.jsonl"), [
    JSON.stringify({ segment_id: "s:evil", status: "ok", path: "../../outside.txt", normalized: "tombstone_needle EVIL" }),
    JSON.stringify({ segment_id: "s:good", status: "ok", path: "public.md", normalized: "tombstone_needle GOOD_SEG" }),
  ].join("\n") + "\n", "utf8");

  const reg = discoverVaultRegistry([{
    vault_id: "home", root: biz, companion: comp, kind: "home",
    dimensions: { role: "home" }, scope: "scope:t:home", trust: "ring0_local",
  }]);
  const asm = assembleAcrossVaults({ registry: reg, currentVaultId: "home", query: "tombstone_needle" });
  const text = JSON.stringify(asm.assembly.frame);
  assert.equal(text.includes("FORGOTTEN_BODY_999"), false);
  assert.equal(text.includes("EVIL"), false);
  assert.equal(text.includes("PUBLIC_BODY_111"), true);
  assert.equal(text.includes("GOOD_SEG"), true);

  // Sensitive roots blocked in discoverVaultDescriptor & m2-policy patterns aligned
  assert.throws(() => discoverVaultDescriptor({ vault_id: "mem", root: path.join(dir, "home", ".memory") }), /sensitive/);
  assert.throws(() => discoverVaultDescriptor({ vault_id: "ssh", root: path.join(dir, ".ssh") }), /sensitive/);
  assert.equal(isSensitiveTarget("/tmp/id_ed25519"), true);
  assert.equal(isSensitiveTarget("/tmp/cert.pfx"), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P2-18: aperture-mcp rejects flag-like open target and sensitive vault paths", async () => {
  const send = (messages, extraArgs = []) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (c) => { out += String(c); });
    child.once("error", reject);
    child.once("close", () => resolve(out.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))));
    child.stdin.end(`${messages.map((m) => JSON.stringify(m)).join("\n")}\n`);
  });
  const res = await send([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aperture_open", arguments: { target: "--evil-flag" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "aperture_vault_discover", arguments: { vaults: ["m=C:/tmp/home/.memory"] } } },
  ], ["--vault-tools"]);
  assert.ok(res[0].error || res[0].result?.isError);
  const msg0 = res[0].error?.message ?? res[0].result?.content?.[0]?.text ?? "";
  assert.match(msg0, /must not start with '-'/);
  assert.ok(res[1].error || res[1].result?.isError);
  const msg1 = res[1].error?.message ?? res[1].result?.content?.[0]?.text ?? "";
  assert.match(msg1, /sensitive path/);
});

test("R2-P1 & R2-P2: crafted .git/HEAD traversal cannot exfiltrate files; missing pointer epoch & receipt mismatch rejected", () => {
  const dir = tempDir("ocerina-sec-r2-");
  const secretFile = path.join(dir, "secret.txt");
  fs.writeFileSync(secretFile, "TOP_SECRET_EXFIL_99999\n", "utf8");
  const repo = path.join(dir, "fake-repo");
  const comp = path.join(dir, "fake-comp");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(comp, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: ../../secret.txt\n", "utf8");
  fs.writeFileSync(path.join(comp, ".git", "HEAD"), "ref: ../../secret.txt\n", "utf8");
  const desc = discoverVaultDescriptor({ vault_id: "r2", root: repo, companion: comp });
  assert.equal(desc.git.head.includes("TOP_SECRET_EXFIL_99999"), false);
  assert.equal(JSON.stringify(desc).includes("TOP_SECRET_EXFIL_99999"), false);

  const registry = makeReg();
  const ptrNoEpoch = returnPointer({
    fromVaultId: "proj", toVaultId: "home", routeId: "r-ep", registryHash: registry.registry_hash,
  });
  const epVal = validateReturnPointer(ptrNoEpoch, { registry, epoch: 3 });
  assert.equal(epVal.status, "rejected");
  assert.ok(epVal.reasons.includes("missing-epoch"));

  const prop = proposeRoute({ registry, currentVaultId: "home", dimensions: { role: "proj" }, epoch: 3 });
  const tamperedCommit = {
    status: "committed",
    transition: {
      from_vault_id: "home", to_vault_id: "proj", route: ["home", "proj"],
      hops: 1, epoch: 3, registry_hash: registry.registry_hash,
    },
    receipt: {
      proposal_id: prop.proposal_id, proposal_hash: prop.proposal_hash,
      registry_hash: registry.registry_hash, from_vault_id: "home", to_vault_id: "evil", hops: 1,
    },
    return_pointer: returnPointer({
      fromVaultId: "proj", toVaultId: "home", routeId: prop.proposal_id,
      registryHash: registry.registry_hash, epoch: 3,
    }),
  };
  const asmOut = assemble({
    packets: [{ packet_id: "p1", slot: "evidence", vault_id: "proj", content: "x", epoch: 3, trust: "ring1_workspace" }],
    epoch: 3, registry, currentVaultId: "home", routeTransition: tamperedCommit,
  });
  assert.equal(asmOut.route.status, "degraded_home");
  assert.ok(asmOut.route.reasons.includes("receipt-transition-mismatch"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Opelia pre-merge blockers & P2s: forged full RouteCommit rejected, CLI ingest bounded, pointer strict keys, lexical byte cap", () => {
  const registry = makeReg();
  const realProp = proposeRoute({ registry, currentVaultId: "home", dimensions: { role: "proj" }, epoch: 3 });

  // Blocker 1: Complete forged RouteCommit (valid registry_hash, valid ReturnPointer, valid topology/scope/epoch,
  // 64-hex fake proposal_hash) MUST be rejected because it has no cryptographically verifiable proposal body!
  const fakeProposalId = "route_forged_1234";
  const forgedFull = {
    status: "committed",
    transition: {
      direction: "forward", from_vault_id: "home", to_vault_id: "proj",
      route: ["home", "proj"], hops: 1, epoch: 3, registry_hash: registry.registry_hash,
    },
    receipt: {
      type: "route.commit", status: "recorded",
      proposal_id: fakeProposalId, proposal_hash: "f".repeat(64),
      registry_hash: registry.registry_hash, from_vault_id: "home", to_vault_id: "proj", hops: 1,
    },
    return_pointer: returnPointer({
      fromVaultId: "proj", toVaultId: "home", routeId: fakeProposalId,
      registryHash: registry.registry_hash, epoch: 3,
    }),
  };
  const forgedAsm = assemble({
    packets: [{ packet_id: "pk1", slot: "evidence", vault_id: "proj", content: "secret", epoch: 3, trust: "ring1_workspace" }],
    epoch: 3, registry, currentVaultId: "home", routeTransition: forgedFull,
  });
  assert.equal(forgedAsm.route.status, "degraded_home");
  assert.ok(forgedAsm.route.reasons.includes("missing-verifiable-proposal"));
  assert.deepEqual(forgedAsm.frame, []);

  // Even if real proposal is embedded, mismatched pointer.route_id or tampered proposal_hash is rejected
  const badPtrCommit = {
    status: "committed",
    proposal: realProp,
    transition: {
      direction: "forward", from_vault_id: "home", to_vault_id: "proj",
      route: ["home", "proj"], hops: 1, epoch: 3, registry_hash: registry.registry_hash,
    },
    receipt: {
      type: "route.commit", status: "recorded",
      proposal_id: realProp.proposal_id, proposal_hash: realProp.proposal_hash,
      registry_hash: registry.registry_hash, from_vault_id: "home", to_vault_id: "proj", hops: 1,
    },
    return_pointer: returnPointer({
      fromVaultId: "proj", toVaultId: "home", routeId: "other-route-id",
      registryHash: registry.registry_hash, epoch: 3,
    }),
  };
  const badPtrAsm = assemble({
    packets: [{ packet_id: "pk1", slot: "evidence", vault_id: "proj", content: "x", epoch: 3, trust: "ring1_workspace" }],
    epoch: 3, registry, currentVaultId: "home", routeTransition: badPtrCommit,
  });
  assert.equal(badPtrAsm.route.status, "degraded_home");
  assert.ok(badPtrAsm.route.reasons.includes("return-pointer-route-id-mismatch"));

  // Valid proposalLookup resolves commit without embedded proposal when trusted lookup matches
  const lookupCommit = {
    ...badPtrCommit,
    proposal: undefined,
    return_pointer: returnPointer({
      fromVaultId: "proj", toVaultId: "home", routeId: realProp.proposal_id,
      registryHash: registry.registry_hash, epoch: 3,
    }),
  };
  const lookupAsm = assemble({
    packets: [{ packet_id: "pk1", slot: "evidence", vault_id: "proj", content: "ok", epoch: 3, trust: "ring1_workspace" }],
    epoch: 3, registry, currentVaultId: "home", routeTransition: lookupCommit,
    proposalLookup: (id) => (id === realProp.proposal_id ? realProp : null),
  });
  assert.equal(lookupAsm.route.status, "active");

  // P2-1: ReturnPointer rejects unknown extra fields even with recomputed valid hash
  const validPtr = returnPointer({
    fromVaultId: "proj", toVaultId: "home", routeId: realProp.proposal_id,
    registryHash: registry.registry_hash, epoch: 3,
  });
  const extraBody = { ...validPtr, sneaky_extra: "boom" };
  delete extraBody.pointer_hash;
  const extraPtr = { ...extraBody, pointer_hash: sha256(extraBody) };
  const extraVal = validateReturnPointer(extraPtr, { registry, epoch: 3 });
  assert.equal(extraVal.status, "rejected");
  assert.ok(extraVal.reasons.includes("return-pointer-schema-invalid"));

  // Blocker 2 & P2-2: cli/state.mjs readIngestSegments enforces bounded caps + lexical total-byte cap works
  const dir = tempDir("ocerina-opelia-caps-");
  const comp = path.join(dir, "comp");
  const biz = path.join(dir, "biz");
  fs.mkdirSync(comp, { recursive: true });
  fs.mkdirSync(biz, { recursive: true });
  const bigLines = [];
  for (let i = 0; i < 650; i += 1) {
    bigLines.push(JSON.stringify({ segment_id: `s:${i}`, status: "ok", normalized: "a".repeat(550) }));
  }
  bigLines.push(JSON.stringify({ segment_id: "s:huge", status: "ok", normalized: "z".repeat(5000) }));
  bigLines.push(JSON.stringify({ segment_id: "s:latest", status: "ok", normalized: "latest_ok" }));
  fs.writeFileSync(path.join(comp, "ingest-hook.jsonl"), `${bigLines.join("\n")}\n`, "utf8");
  const cliSegs = readIngestSegments(comp);
  assert.ok(cliSegs.length <= 500);
  assert.equal(cliSegs.some((s) => s.segment_id === "s:huge"), false);
  assert.equal(cliSegs.some((s) => s.segment_id === "s:latest"), true);

  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(path.join(biz, `f${i}.txt`), `cap_needle ${"x".repeat(400)}\n`, "utf8");
  }
  const desc = discoverVaultDescriptor({ vault_id: "cap", root: biz, kind: "project" });
  const capped = gatherVaultPacketsReadOnly({
    descriptor: desc, query: "cap_needle", maxPackets: 10, maxScanTotalBytes: 900,
  });
  assert.ok(capped.length > 0 && capped.length <= 2);

  // QunaI P2: *.env (prod.env/server.env/config.env) & .secrets/ blocked by both m2-policy and generic oc r / oc f
  for (const target of ["prod.env", "server.env", "config.env", ".secrets/prod.env", ".secrets/key.txt", ".credentials/a.json"]) {
    assert.equal(isSensitiveTarget(path.join(biz, target)), true, `m2-policy should block ${target}`);
  }
  const secDir = path.join(biz, ".secrets");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(path.join(secDir, "prod.env"), "env_p2_needle PROD_SECRET_8888\n", "utf8");
  fs.writeFileSync(path.join(biz, "server.env"), "env_p2_needle SERVER_SECRET_7777\n", "utf8");
  const ocBin = path.join(process.cwd(), "bin", "oc.mjs");
  const rProd = spawnSync(process.execPath, [ocBin, "r", ".secrets/prod.env", "--business", biz, "--companion", comp], {
    cwd: biz, encoding: "utf8", windowsHide: true,
  });
  assert.notEqual(rProd.status, 0);
  assert.equal((rProd.stdout || "").includes("PROD_SECRET_8888"), false);
  const fEnv = spawnSync(process.execPath, [ocBin, "f", "env_p2_needle", "--full", "--business", biz, "--companion", comp], {
    cwd: biz, encoding: "utf8", windowsHide: true,
  });
  assert.equal(fEnv.status, 0);
  assert.equal((fEnv.stdout || "").includes("PROD_SECRET_8888"), false);
  assert.equal((fEnv.stdout || "").includes("SERVER_SECRET_7777"), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
