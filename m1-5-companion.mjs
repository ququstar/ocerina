import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256, canonicalJson } from "./contracts.mjs";
import { withFileLock } from "./file-lock.mjs";
import {
  M1_SCHEMA_VERSION,
  IsolationStore,
  instanceEnvelope,
  parseScope,
  validateScope,
  verifyEnvelope,
} from "./m1-isolation.mjs";
import {
  PLAN_FILENAME,
  approvePlan,
  createPlan,
  evaluatePolicy,
  isSensitiveTarget,
  loadControl,
  loadPolicy,
  revokeGrant,
} from "./m2-policy.mjs";
import { validateCommittedFrame } from "./projector.mjs";

export const M15_SCHEMA_VERSION = "m1.5-companion-v0";
const ISOLATION_DIRNAME = "isolation";
const DEFAULT_IDENTITY = Object.freeze({
  agent_id: "cli-agent",
  instance_id: "cli-instance",
  task_id: "cli-task",
  session_id: "cli-session",
});
const PIPELINES = Object.freeze(["p0", "p1", "p2", "p3", "p4", "p5"]);
const SCAN_PIPES = Object.freeze(["p0", "p1", "p2", "p3", "p4", "p5"]);
const CORE_SCAN_PIPES = Object.freeze(["p0", "p1", "p3"]);
const SCAN_PIPE_FILES = Object.freeze({
  p0: "p0-session.mjs",
  p1: "p1-env-tool.mjs",
  p2: "p2-external.mjs",
  p3: "p3-repo.mjs",
  p4: "p4-peers.mjs",
  p5: "p5-human.mjs",
});
const PIPES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "pipes");
const now = () => new Date().toISOString();

function safeDir(v, name) {
  if (!v || typeof v !== "string") throw new Error(`${name} is required`);
  return path.resolve(v);
}

function git(args, cwd) {
  try {
    const output = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    return { available: true, output };
  } catch (e) {
    return { available: false, error: e.message };
  }
}

function runGit(args, cwd) {
  const r = git(args, cwd);
  if (!r.available) throw new Error("git_unavailable");
  return r.output;
}

function files(companion) {
  return {
    log: path.join(companion, "companion.log.jsonl"),
    frames: path.join(companion, "frames.jsonl"),
    state: path.join(companion, "state.json"),
    meta: path.join(companion, "companion.json"),
    ingest: path.join(companion, "ingest-hook.jsonl"),
    projections: path.join(companion, "projections.jsonl"),
    gitignore: path.join(companion, ".gitignore"),
  };
}

function ledgerFiles(companion) {
  const base = [
    "companion.json",
    "frames.jsonl",
    "companion.log.jsonl",
    "state.json",
    "ingest-hook.jsonl",
    "projections.jsonl",
    ".gitignore",
  ];
  const optional = [
    "nudges.muted.json",
    "receipts.jsonl",
    "watch-journal.jsonl",
    "doorplates.jsonl",
    "reality-ledger.jsonl",
    "runtime-receipts.jsonl",
  ];
  for (const name of optional) {
    if (companion && fs.existsSync(path.join(companion, name))) {
      base.push(name);
    }
  }
  return base;
}

function append(file, value) {
  fs.appendFileSync(file, canonicalJson(value) + "\n", "utf8");
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

function disabled(raw = []) {
  const out = new Set(
    raw
      .map(String)
      .map((x) => x.toLowerCase().replace(/^--disable-pipe[= ]?/, ""))
      .filter(Boolean),
  );
  return PIPELINES.filter((p) => out.has(p));
}

function capability(gitOk, missing) {
  return {
    capability: gitOk && !missing.length ? "full" : "degraded",
    degraded: !gitOk || missing.length > 0,
    git: gitOk ? "available" : "unavailable",
    missing_pipes: missing,
  };
}

function receipt(op, payload, cap, commit = null) {
  const core = {
    operation: op,
    frame_hash: payload.frame_hash ?? null,
    content_hash: payload.content_hash ?? null,
    scope: payload.scope ?? null,
    epoch: payload.epoch ?? 0,
    commit,
    capability: cap,
  };
  return { schema_version: M15_SCHEMA_VERSION, ...core, receipt_hash: sha256(core) };
}

function scanPayload(business, companion) {
  return {
    business_root: business,
    companion_root: companion,
    scope: null,
    epoch: 0,
    frame_hash: null,
    content_hash: null,
  };
}

function visibilityForScope(scope) {
  const { kind } = parseScope(scope);
  return kind;
}

function resolveIdentity(options, raw) {
  return {
    agent_id: options.agent ?? raw.agent_id ?? DEFAULT_IDENTITY.agent_id,
    instance_id: options.instance ?? raw.instance_id ?? DEFAULT_IDENTITY.instance_id,
    task_id: options.task ?? raw.task_id ?? DEFAULT_IDENTITY.task_id,
    session_id: options.session ?? raw.session_id ?? DEFAULT_IDENTITY.session_id,
  };
}

function collectShardEvents(directory) {
  const events = [];
  if (!fs.existsSync(directory)) return events;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".shard.jsonl")) continue;
    for (const record of readLines(path.join(directory, entry.name))) {
      try {
        verifyEnvelope(record.envelope);
        events.push(record);
      } catch {
        // Corrupt records are quarantined by each IsolationStore instance on replay.
      }
    }
  }
  return events;
}

export function isPathNestedOrSame(a, b, pathMod = path, winCase = process.platform === "win32") {
  const absA = pathMod.resolve(a);
  const absB = pathMod.resolve(b);
  const same = winCase ? absA.toLowerCase() === absB.toLowerCase() : absA === absB;
  const rel = pathMod.relative(absA, absB);
  const rev = pathMod.relative(absB, absA);
  const nested = (p) => Boolean(p) && !pathMod.isAbsolute(p) && !p.startsWith(".." + pathMod.sep) && p !== "..";
  return same || nested(rel) || nested(rev);
}

function ensureCompanion(companion, business) {
  if (isPathNestedOrSame(business, companion)) {
    throw new Error("companion and business directories must be disjoint");
  }
  return withCompanionLock(companion, () => {
    fs.mkdirSync(companion, { recursive: true });
    const f = files(companion);
    if (!fs.existsSync(f.meta)) {
      const meta = { schema_version: M15_SCHEMA_VERSION, business_root: path.resolve(business), created_at: now() };
      fs.writeFileSync(f.meta, canonicalJson(meta) + "\n");
    }
    if (!fs.existsSync(f.frames)) fs.writeFileSync(f.frames, "");
    if (!fs.existsSync(f.log)) fs.writeFileSync(f.log, "");
    if (!fs.existsSync(f.ingest)) fs.writeFileSync(f.ingest, "");
    if (!fs.existsSync(f.projections)) fs.writeFileSync(f.projections, "");
    if (!fs.existsSync(f.state)) {
      const empty = { schema_version: M15_SCHEMA_VERSION, epoch: 0, frames: [], snapshot_hash: sha256([]) };
      fs.writeFileSync(f.state, canonicalJson(empty) + "\n");
    }
    const ignored = [
      "start.last",
      "start.*.last",
      "ior.seen.json",
      "nudge.state.json",
      "nudge.*.state.json",
      "watch.lease.json",
      "watch.start-journal.last",
      "plugin-audit.jsonl",
      "circuit-breaker.json",
      "plugins/",
      "*.lock",
      "*.tmp",
    ];
    const existingIgnore = fs.existsSync(f.gitignore) ? fs.readFileSync(f.gitignore, "utf8") : "";
    const missingIgnore = ignored.filter((entry) => !existingIgnore.split(/\r?\n/).includes(entry));
    if (missingIgnore.length > 0) {
      const prefix = existingIgnore && !existingIgnore.endsWith("\n") ? `${existingIgnore}\n` : existingIgnore;
      fs.writeFileSync(f.gitignore, `${prefix}${missingIgnore.join("\n")}\n`, "utf8");
    }
    if (!fs.existsSync(path.join(companion, ".git"))) {
      const r = git(["init", "--quiet"], companion);
      if (!r.available) return false;
    }
    const gitOk = git(["--version"], companion).available;
    if (gitOk && !git(["rev-parse", "--verify", "HEAD"], companion).available) {
      commit(companion, "companion baseline");
    }
    return gitOk;
  });
}

function withCompanionLock(companion, fn) {
  const key = path.resolve(companion);
  return withFileLock(path.join(key, "companion.git.lock"), fn, {
    staleMs: 15000,
    maxWaitMs: 15000,
    pollMs: 10,
    reentrantKey: key,
    timeoutError: () => new Error("companion_lock_timeout"),
  });
}

function commit(companion, message) {
  return withCompanionLock(companion, () => {
    runGit(["add", "--", ...ledgerFiles(companion)], companion);
    const staged = git(["diff", "--cached", "--name-only"], companion);
    if (staged.available && staged.output) {
      runGit(
        ["-c", "user.name=Aperture", "-c", "user.email=aperture@localhost", "commit", "--quiet", "-m", message],
        companion,
      );
    }
    return runGit(["rev-parse", "HEAD"], companion);
  });
}

export function commitCompanion({ business, companion, message = "companion update" } = {}) {
  companion = safeDir(companion, "companion");
  let businessDir = business;
  if (!businessDir) {
    const meta = files(companion).meta;
    if (fs.existsSync(meta)) {
      try {
        businessDir = JSON.parse(fs.readFileSync(meta, "utf8")).business_root;
      } catch {
        businessDir = path.dirname(companion);
      }
    } else {
      businessDir = path.dirname(companion);
    }
  }
  businessDir = safeDir(businessDir, "business");
  return withCompanionLock(companion, () => {
    const gitOk = ensureCompanion(companion, businessDir);
    if (!gitOk) return { commit: null, capability: capability(false, []) };
    return { commit: commit(companion, message), capability: capability(true, []) };
  });
}

function persistState(companion, state) {
  fs.writeFileSync(files(companion).state, canonicalJson(state) + "\n");
  return state;
}

function reconstruct(companion) {
  const frames = readLines(files(companion).frames);
  const seen = new Map();
  let epoch = 0;
  for (const frame of frames) {
    if (frame.revoked) continue;
    const key = frame.frame_hash ?? frame.content_hash;
    if (!seen.has(key)) seen.set(key, frame);
    epoch = Math.max(epoch, Number(frame.epoch) || 0);
  }
  const list = [...seen.values()].sort((a, b) => (a.frame_hash ?? "").localeCompare(b.frame_hash ?? ""));
  return { schema_version: M15_SCHEMA_VERSION, epoch, frames: list, snapshot_hash: sha256(list) };
}

export function init({ business, companion }) {
  business = safeDir(business, "business");
  companion = safeDir(companion, "companion");
  const gitOk = ensureCompanion(companion, business);
  const cap = capability(gitOk, []);
  const payload = scanPayload(business, companion);
  append(files(companion).log, { ...payload, ...receipt("init", payload, cap, null), at: now() });
  const c = gitOk ? commit(companion, "companion init") : null;
  return { ...payload, ...receipt("init", payload, cap, c) };
}

export function policyGate(options, operation, request = {}) {
  const policy = loadPolicy(options.policy);
  const storeDir = safeDir(options.companion, "companion");
  const control = loadControl(storeDir);
  if (control.revoked.has(policy.policy_hash)) {
    throw new Error(`policy-denied: revoked policy_hash ${policy.policy_hash}`);
  }
  if (control.lastApproval && control.lastApproval.revoked) {
    throw new Error("policy-denied: active grant revoked");
  }
  if (request.instance_id !== undefined && control.revoked.has(request.instance_id)) {
    throw new Error(`policy-denied: revoked instance ${request.instance_id}`);
  }
  const verdict = evaluatePolicy(policy, { action: operation, ...request });
  if (!verdict.allowed) {
    throw new Error(`policy-denied: ${verdict.reasons.join("; ")}`);
  }
  const active = control.lastApproval;
  if (options.planHash !== undefined && (!active || options.planHash !== active.plan_hash)) {
    throw new Error("policy-denied: plan-hash does not match the approved plan");
  }
  return {
    policy_hash: policy.policy_hash,
    plan_hash: active ? active.plan_hash : null,
    epoch: control.epoch,
    revoked: false,
  };
}

export function sync(options = {}) {
  const { business, companion, input, disablePipe = [] } = options;
  const businessDir = safeDir(business, "business");
  const companionDir = safeDir(companion, "companion");
  if (options.policy && typeof input === "string" && isSensitiveTarget(input)) {
    throw new Error("policy-denied: sensitive-target input file");
  }
  const raw = typeof input === "string" ? JSON.parse(fs.readFileSync(input, "utf8")) : (input ?? {});
  const gate = options.policy
    ? policyGate(options, "sync", {
        dir: businessDir,
        trust: raw.trust,
        content: raw.content ?? raw,
        pipe: raw.pipe,
        instance_id: resolveIdentity(options, raw).instance_id,
      })
    : null;
  return withCompanionLock(companionDir, () => {
    const gitOk = ensureCompanion(companionDir, businessDir);
    const missing = disabled(disablePipe);
    const content = raw.content ?? raw;
    const scope = options.scope ?? raw.scope ?? "public";
    parseScope(scope);
    const identity = resolveIdentity(options, raw);
    const visibility = raw.visibility ?? visibilityForScope(scope);
    const epoch = Number.isInteger(raw.epoch) ? raw.epoch : 0;
    const envelopeInput = {
      ...identity,
      scope,
      epoch,
      visibility,
      source: raw.source ?? "companion-cli",
      trust: raw.trust ?? "ring1_workspace",
      content,
    };
    validateScope(instanceEnvelope(envelopeInput), identity);
    const store = new IsolationStore({ directory: path.join(companionDir, ISOLATION_DIRNAME), ...identity });
    const ev = store.appendShard(envelopeInput);
    const snapshot = store.reduce(collectShardEvents(store.directory), { role: "reducer" });
    const frame = {
      schema_version: M15_SCHEMA_VERSION,
      status: "committed",
      frame_id: raw.frame_id ?? `frame_${ev.envelope.content_hash.slice(0, 16)}`,
      content,
      content_hash: ev.envelope.content_hash,
      scope: ev.envelope.scope,
      epoch: ev.envelope.epoch,
      source: ev.envelope.source,
    };
    frame.frame_hash = sha256(frame);
    if (scope === "public" || visibility === "public") append(files(companionDir).frames, frame);
    const isolation = {
      schema_version: M1_SCHEMA_VERSION,
      epoch: snapshot.epoch,
      snapshot_hash: snapshot.snapshot_hash,
    };
    const state = persistState(companionDir, { ...reconstruct(companionDir), isolation });
    const cap = capability(gitOk, missing);
    append(files(companionDir).log, { ...state, ...receipt("sync", frame, cap, null), at: now() });
    const c = gitOk ? commit(companionDir, "companion sync") : null;
    const result = { ...state, isolation, ...receipt("sync", frame, cap, c) };
    if (gate) result.policy = gate;
    return result;
  });
}

export function replay({ companion }) {
  companion = safeDir(companion, "companion");
  const state = reconstruct(companion);
  const gitAvailable = fs.existsSync(path.join(companion, ".git")) && git(["--version"], companion).available;
  const head = gitAvailable ? git(["rev-parse", "--verify", "HEAD"], companion) : { available: false };
  const commitHash = head.available ? head.output : null;
  const trackedChanges = gitAvailable
    ? git(["diff", "--name-only", "HEAD", "--", ...ledgerFiles(companion)], companion)
    : { available: false, output: "" };
  const untracked = gitAvailable
    ? git(["ls-files", "--others", "--exclude-standard"], companion)
    : { available: false, output: "" };
  const unexpectedUntracked = untracked.available
    ? untracked.output.split(/\r?\n/).filter((name) => (
      name && name !== "circuit-breaker.json" && !/^circuit-breaker\.json\..*\.(?:lock|tmp|reclaim)$/.test(name)
    ))
    : [];
  const tracked = gitAvailable
    ? git(["ls-files", "--error-unmatch", ...ledgerFiles(companion)], companion).available
    : false;
  let ingestValid = true;
  let projectionsValid = true;
  let journalValid = true;
  try {
    readLines(path.join(companion, "watch-journal.jsonl"));
  } catch {
    journalValid = false;
  }
  try {
    readLines(files(companion).ingest);
  } catch {
    ingestValid = false;
  }
  try {
    readLines(files(companion).projections);
  } catch {
    projectionsValid = false;
  }
  const ledgerConsistent = Boolean(
    commitHash &&
      trackedChanges.available &&
      !trackedChanges.output &&
      untracked.available &&
      unexpectedUntracked.length === 0 &&
      tracked &&
      ingestValid &&
      projectionsValid &&
      journalValid,
  );
  const missing = ledgerConsistent ? [] : ["companion_ledger_uncommitted_or_invalid"];
  const cap = capability(gitAvailable && ledgerConsistent, missing);
  return {
    ...state,
    commit: commitHash,
    git_consistent: ledgerConsistent,
    ledger_consistent: ledgerConsistent,
    ingest_valid: ingestValid,
    projections_valid: projectionsValid,
    ...receipt("replay", state, cap, commitHash),
  };
}

function summarizePipeItem(pipe, item) {
  const kind = item.kind ?? "item";
  if (item.denied) return `denied=${item.denied}${item.path ? ` (${item.path})` : ""}`;
  if (kind === "runtime") {
    if (!item.available) return `${item.tool ?? "tool"} unavailable`;
    const ver = String(item.version ?? "")
      .replace(/^git version\s+/i, "")
      .slice(0, 28);
    return `${item.tool ?? "tool"} ${ver} (${item.latency_ms ?? 0}ms)`;
  }
  if (kind === "file") {
    const base = item.source_uri ? path.basename(item.source_uri) : "file";
    return item.exists ? `${base} ${item.size ?? 0}B` : `${base} missing`;
  }
  if (kind === "channel") return `${item.name ?? "channel"} state=${item.state ?? "unknown"}`;
  if (kind === "git_repo") {
    if (item.available === false) return `git unavailable`;
    const head = item.unborn_head ? "unborn" : String(item.head ?? "").slice(0, 7);
    const last = item.commits?.[0]?.subject ? ` last="[data] ${String(item.commits[0].subject).slice(0, 36)}"` : "";
    const test = item.project?.test_script ? ` test="[data] ${item.project.test_script.slice(0, 32)}"` : "";
    const base = [
      `branch=${item.branch ?? "?"}`,
      `head=${head}`,
      `dirty=${Boolean(item.dirty)}`,
      `files=${item.tracked_files ?? 0}`,
    ].join(" ");
    return `${base}${test}${last}`;
  }
  if (kind === "dir_scan") {
    const keys = (item.key_files ?? []).map((k) => k.path).join(",");
    const skipped = Number(item.sensitive_skipped ?? 0);
    const root = `root_entries=${item.entry_count ?? 0}`;
    const skip = skipped > 0 ? ` sensitive_skipped=${skipped}` : "";
    return `files=${item.file_count ?? 0} ${root} empty=${Boolean(item.empty_dir)}${skip}${
      keys ? ` keys=[${keys}]` : ""
    }`;
  }
  if (kind === "baseline_check") return `${item.path ?? "file"} status=${item.status ?? "unknown"}`;
  if (kind === "echo_proposal") {
    return `echo(${(item.reasons ?? []).join(",")}) obj="${String(item.objective ?? "").slice(0, 36)}"`;
  }
  if (kind === "refute_proposal") {
    return `refute(${item.verdict ?? "unknown"}) target=${item.assertion_id ?? "?"} reason=${item.reason ?? "?"}`;
  }
  if (kind === "assertion_review") return `assertion ${item.id ?? "?"} status=${item.status ?? "?"}`;
  if (kind === "absence") return `absence=${item.absence ?? "unchecked"}`;
  if (kind === "external_doc" || kind === "external_probe") {
    const label = String(item.title ?? item.url_origin ?? "").slice(0, 40);
    return `verify=${item.verification ?? "unknown"} ${label}`.trim();
  }
  if (kind === "member_status") return `${item.agent_id ?? "?"} state=${item.state ?? "unknown"}`;
  if (kind === "handoff_card") {
    const subject = String(item.subject ?? "").slice(0, 36);
    return `${item.from_agent ?? "?"}->${item.to_agent ?? "?"}: ${subject}`;
  }
  if (kind === "frozen_ledger") return `frozen=${item.record_count ?? 0}`;
  if (kind === "policy_anchor") {
    return `max=${item.max_privilege ?? "?"} pipes=[${(item.pipes ?? []).join(",")}]`;
  }
  if (kind === "control_state") return `epoch=${item.epoch ?? 0} revoked=${(item.revoked ?? []).length}`;
  if (kind === "human_pin") return `[${item.priority ?? "normal"}] ${String(item.text ?? "").slice(0, 64)}`;
  if (kind === "collector_file") return `${item.path ?? "file"} ${item.size ?? 0}B`;
  return null;
}

function compactItemDetail(item) {
  const detail = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === "tail_lines" && Array.isArray(v)) detail[k] = v.slice(-10);
    else if (k === "commits" && Array.isArray(v)) detail[k] = v.slice(0, 5);
    else if (typeof v === "string" && v.length > 500) detail[k] = v.slice(0, 500) + "...";
    else detail[k] = v;
  }
  return detail;
}

function pipeEvidenceSummaries(pipe, envelope) {
  const out = [];
  for (const item of Array.isArray(envelope.items) ? envelope.items : []) {
    const summary = summarizePipeItem(pipe, item);
    out.push({
      pipe,
      kind: item.kind ?? "item",
      source_uri: item.source_uri ?? envelope.source_uri ?? null,
      content_hash: item.content_hash ?? envelope.content_hash ?? null,
      trust: envelope.trust ?? null,
      expires_at: envelope.expires_at ?? null,
      ...(summary ? { summary } : {}),
      ...(item.status !== undefined ? { status: item.status } : {}),
      ...(item.state !== undefined && item.status === undefined ? { status: item.state } : {}),
      ...(item.denied !== undefined ? { denied: item.denied } : {}),
      ...(item.verdict !== undefined ? { verdict: item.verdict } : {}),
      ...(item.verification !== undefined ? { verification: item.verification } : {}),
      ...(item.absence !== undefined ? { absence: item.absence } : {}),
      ...(item.epoch !== undefined ? { epoch: item.epoch } : {}),
      ...(item.path !== undefined ? { path: item.path } : {}),
      detail: compactItemDetail(item),
    });
  }
  return out;
}

function runScanPipes(options, businessDir, companionDir, policy) {
  const disabledSet = new Set(disabled(options.disablePipe ?? []));
  const allowed = policy ? SCAN_PIPES.filter((p) => policy.pipes.includes(p)) : [...SCAN_PIPES];
  const results = {};
  const missing = [];
  const evidence = [];
  for (const pipe of SCAN_PIPES) {
    if (!allowed.includes(pipe) || disabledSet.has(pipe)) {
      const core = CORE_SCAN_PIPES.includes(pipe);
      if (core || disabledSet.has(pipe)) missing.push(pipe);
      results[pipe] = { status: "disabled" };
      continue;
    }
    const args = [];
    if (pipe === "p0") {
      if (!options.p0Input) {
        missing.push(pipe);
        results[pipe] = { status: "failed", error: "missing --p0-input for p0 pipe" };
        continue;
      }
      args.push("--input", path.resolve(options.p0Input));
    } else if (pipe === "p1") {
      for (const file of options.p1Files ?? []) args.push("--file", path.resolve(file));
      if (policy) for (const dir of policy.allow_dirs) args.push("--allow-dir", dir);
    } else if (pipe === "p2") {
      for (const file of options.p2Archives ?? []) args.push("--archive", path.resolve(file));
      if (options.policy) args.push("--policy", path.resolve(options.policy));
    } else if (pipe === "p3") {
      args.push("--dir", businessDir);
      if (options.p3Baseline) args.push("--baseline", path.resolve(options.p3Baseline));
    } else if (pipe === "p4") {
      if (options.p4SharedDir) args.push("--shared-dir", path.resolve(options.p4SharedDir));
      if (options.p4Roster) args.push("--roster", path.resolve(options.p4Roster));
    } else {
      if (options.policy) {
        args.push("--policy", path.resolve(options.policy), "--companion", companionDir, "--business", businessDir);
        if (options.p5Pins) args.push("--pins", path.resolve(options.p5Pins));
      }
    }
    const script = path.join(PIPES_DIR, SCAN_PIPE_FILES[pipe]);
    try {
      const stdout = execFileSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        timeout: 60000,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const envelope = JSON.parse(stdout);
      if (envelope.pipe !== pipe || envelope.schema_version !== "m3-pipe-v0") {
        throw new Error("pipe output failed m3-pipe-v0 contract");
      }
      results[pipe] = {
        status: envelope.status,
        degraded: Boolean(envelope.degraded),
        content_hash: envelope.content_hash,
        item_count: (envelope.items ?? []).length,
      };
      if (envelope.status === "degraded" || envelope.degraded) missing.push(pipe);
      evidence.push(...pipeEvidenceSummaries(pipe, envelope));
    } catch (error) {
      missing.push(pipe);
      results[pipe] = { status: "failed", error: String(error.message).slice(0, 240) };
    }
  }
  return { results, missing, evidence };
}

export function scan(options = {}) {
  const { business, companion, disablePipe = [] } = options;
  const businessDir = safeDir(business, "business");
  const companionDir = safeDir(companion, "companion");
  const gate = options.policy ? policyGate(options, "scan", { dir: businessDir }) : null;
  const gitOk = ensureCompanion(companionDir, businessDir);
  const missing = disabled(disablePipe);
  const businessStatus = git(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"], businessDir);
  const payload = scanPayload(businessDir, companionDir);
  const out = {
    business_clean: businessStatus.available && !businessStatus.output,
    business_git_available: businessStatus.available,
  };
  if (options.runPipes) {
    const policy = options.policy ? loadPolicy(options.policy) : null;
    const pipeRun = runScanPipes(options, businessDir, companionDir, policy);
    for (const pipe of pipeRun.missing) if (!missing.includes(pipe)) missing.push(pipe);
    out.pipes = pipeRun.results;
    out.evidence = pipeRun.evidence;
  }
  const cap = capability(gitOk && businessStatus.available, missing);
  Object.assign(out, receipt("scan", payload, cap, null));
  if (gate) out.policy = gate;
  append(files(companionDir).log, { ...out, at: now() });
  const commitHash = gitOk ? commit(companionDir, "companion scan") : null;
  Object.assign(out, receipt("scan", payload, cap, commitHash));
  return out;
}

export function view({ companion }) {
  companion = safeDir(companion, "companion");
  const state = reconstruct(companion);
  const gitOk = git(["--version"], companion).available;
  const commitHash = gitOk ? git(["rev-parse", "HEAD"], companion).output : null;
  return { ...state, ...receipt("view", state, capability(gitOk, []), commitHash) };
}

export function openFrame({ companion, frameHash, scope = null, epoch = null, trust = null }) {
  companion = safeDir(companion, "companion");
  const frame = readLines(files(companion).frames).find((x) => x.frame_hash === frameHash);
  if (!frame) throw new Error("frame not found");
  validateCommittedFrame(frame, { scope, epoch, trust });
  const gitOk = git(["--version"], companion).available;
  const commitHash = gitOk ? git(["rev-parse", "HEAD"], companion).output : null;
  return { ...frame, ...receipt("open", frame, capability(gitOk, []), commitHash) };
}

export function plan(options = {}) {
  const companionDir = safeDir(options.companion, "companion");
  const policy = loadPolicy(options.policy);
  const control = loadControl(companionDir);
  const created = createPlan({ policy, currentEpoch: control.epoch });
  fs.mkdirSync(companionDir, { recursive: true });
  const file = path.join(companionDir, PLAN_FILENAME);
  fs.writeFileSync(file, canonicalJson({ plan: created.plan, plan_hash: created.plan_hash }) + "\n", "utf8");
  return {
    operation: "plan",
    plan_hash: created.plan_hash,
    policy_hash: created.policy_hash,
    epoch: created.epoch,
    revoked: false,
  };
}

export function approve(options = {}) {
  const companionDir = safeDir(options.companion, "companion");
  const file = path.join(companionDir, PLAN_FILENAME);
  if (!fs.existsSync(file)) throw new Error("policy plan not found; run plan first");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  const planHash = options.planHash ?? stored.plan_hash;
  const receiptRecord = approvePlan({
    storeDir: companionDir,
    plan: stored.plan,
    planHash,
    actorTrust: "ring0_local",
    save: Boolean(options.save),
  });
  return { operation: "approve", ...receiptRecord };
}

export function revoke(options = {}) {
  const companionDir = safeDir(options.companion, "companion");
  const receiptRecord = revokeGrant({
    storeDir: companionDir,
    targetId: options.target,
    reason: options.reason ?? "",
  });
  return { operation: "revoke", ...receiptRecord };
}

function argsToOptions(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === "--business") o.business = a[++i];
    else if (x === "--companion") o.companion = a[++i];
    else if (x === "--input") o.input = a[++i];
    else if (x === "--frame") o.frameHash = a[++i];
    else if (x === "--disable-pipe") (o.disablePipe ??= []).push(a[++i]);
    else if (x === "--agent") o.agent = a[++i];
    else if (x === "--instance") o.instance = a[++i];
    else if (x === "--task") o.task = a[++i];
    else if (x === "--session") o.session = a[++i];
    else if (x === "--scope") o.scope = a[++i];
    else if (x === "--policy") o.policy = a[++i];
    else if (x === "--run-pipes") o.runPipes = true;
    else if (x === "--p0-input") o.p0Input = a[++i];
    else if (x === "--p1-file") (o.p1Files ??= []).push(a[++i]);
    else if (x === "--p2-archive") (o.p2Archives ??= []).push(a[++i]);
    else if (x === "--p3-baseline") o.p3Baseline = a[++i];
    else if (x === "--p4-shared-dir") o.p4SharedDir = a[++i];
    else if (x === "--p4-roster") o.p4Roster = a[++i];
    else if (x === "--p5-pins") o.p5Pins = a[++i];
    else if (x === "--plan-hash") o.planHash = a[++i];
    else if (x === "--save") o.save = true;
    else if (x === "--target") o.target = a[++i];
    else if (x === "--reason") o.reason = a[++i];
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const [cmd, ...a] = process.argv.slice(2);
    const o = argsToOptions(a);
    let result;
    if (cmd === "init") result = init(o);
    else if (cmd === "sync") result = sync(o);
    else if (cmd === "replay") result = replay(o);
    else if (cmd === "scan") result = scan(o);
    else if (cmd === "view") result = view(o);
    else if (cmd === "open") result = openFrame(o);
    else if (cmd === "plan") result = plan(o);
    else if (cmd === "approve") result = approve(o);
    else if (cmd === "revoke") result = revoke(o);
    else throw new Error("usage: init|sync|scan|view|open|replay|plan|approve|revoke");
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
