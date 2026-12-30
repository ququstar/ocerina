import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "./contracts.mjs";

export const M1_SCHEMA_VERSION = "m1-isolation-v0";
export const SCOPES = Object.freeze([
  "public",
  "member/<agent_id>",
  "task/<task_id>/<session_id>",
  "branch/<branch_id>",
]);
export const SCOPE_KINDS = Object.freeze(["public", "member", "task", "branch"]);
export const VISIBILITIES = Object.freeze(["public", "member", "task", "branch", "private"]);
export const TRUSTS = Object.freeze(["ring0_local", "ring1_workspace", "ring2_external"]);

function text(v, name) {
  if (typeof v !== "string" || !v.trim()) throw new Error("unsafe identifier");
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error("unsafe identifier");
  if (v === "." || v === ".." || v.includes("\\") || v.includes("/")) throw new Error("unsafe identifier");
  return v;
}

export function parseScope(scope) {
  if (typeof scope !== "string" || !scope.trim()) throw new Error("scope contains unsafe path characters");
  if (/[\u0000-\u001f\u007f\\]/.test(scope)) throw new Error("scope contains unsafe path characters");
  if (scope === "public") return { kind: "public", scope };
  let m = /^member\/([^/]+)$/.exec(scope);
  if (m) {
    text(m[1], "agent_id");
    return { kind: "member", agent_id: m[1], scope };
  }
  m = /^task\/([^/]+)\/([^/]+)$/.exec(scope);
  if (m) {
    text(m[1], "task_id");
    text(m[2], "session_id");
    return { kind: "task", task_id: m[1], session_id: m[2], scope };
  }
  m = /^branch\/([^/]+)$/.exec(scope);
  if (m) {
    text(m[1], "branch_id");
    return { kind: "branch", branch_id: m[1], scope };
  }
  throw new Error("invalid scope");
}

export function scopeFor({ kind = "public", agent_id, task_id, session_id, branch_id } = {}) {
  if (kind === "public") return "public";
  if (kind === "member") return `member/${text(agent_id, "agent_id")}`;
  if (kind === "task") return `task/${text(task_id, "task_id")}/${text(session_id, "session_id")}`;
  if (kind === "branch") return `branch/${text(branch_id, "branch_id")}`;
  throw new Error("invalid scope kind");
}

export function trustMeetM1(...rings) {
  const vals = rings.map((v) => TRUSTS.indexOf(v));
  if (!vals.length || vals.some((v) => v < 0)) throw new Error("invalid trust");
  return TRUSTS[Math.max(...vals)];
}

function normalizeIdentity(raw) {
  for (const k of [
    "agent_id",
    "instance_id",
    "task_id",
    "session_id",
    "scope",
    "epoch",
    "visibility",
    "source",
    "trust",
  ]) {
    if (raw[k] === undefined) throw new Error(`envelope requires ${k}`);
  }
  parseScope(raw.scope);
  for (const k of ["agent_id", "instance_id", "task_id", "session_id", "source", "trust"]) {
    text(raw[k], k);
  }
  if (!Number.isInteger(raw.epoch) || raw.epoch < 0) throw new Error("epoch must be non-negative integer");
  if (!VISIBILITIES.includes(raw.visibility)) throw new Error("invalid visibility");
  if (!TRUSTS.includes(raw.trust)) throw new Error("invalid trust");
}

export function instanceEnvelope(raw = {}) {
  normalizeIdentity(raw);
  const content = raw.content ?? null;
  const content_hash = raw.content_hash ?? sha256(content);
  if (content_hash !== sha256(content)) throw new Error("canonical content hash mismatch");
  const out = {
    schema_version: M1_SCHEMA_VERSION,
    agent_id: raw.agent_id,
    instance_id: raw.instance_id,
    task_id: raw.task_id,
    session_id: raw.session_id,
    scope: raw.scope,
    epoch: raw.epoch,
    parent_frame_id: raw.parent_frame_id ?? null,
    content_hash,
    visibility: raw.visibility,
    source: raw.source,
    trust: raw.trust,
    content,
  };
  out.envelope_hash = sha256(out);
  return out;
}

export const InstanceEnvelope = instanceEnvelope;

export function verifyEnvelope(env, expected = {}) {
  const copy = { ...env };
  delete copy.envelope_hash;
  if (env.envelope_hash !== sha256(copy)) throw new Error("envelope hash mismatch");
  if (env.content_hash !== sha256(env.content)) throw new Error("canonical content hash mismatch");
  parseScope(env.scope);
  for (const [k, v] of Object.entries(expected)) {
    if (v !== undefined && env[k] !== v) throw new Error(`scope/identity mismatch: ${k}`);
  }
  return env;
}

export function event(raw = {}) {
  const envelope = raw.envelope ?? instanceEnvelope(raw);
  verifyEnvelope(envelope);
  const type = raw.type ?? "frame";
  const out = {
    schema_version: M1_SCHEMA_VERSION,
    type,
    ...envelope,
    envelope,
    event_id: raw.event_id ?? sha256({ type, envelope_hash: envelope.envelope_hash }),
    revoked: Boolean(raw.revoked),
    frozen: Boolean(raw.frozen),
    quarantine: Boolean(raw.quarantine),
  };
  out.event_hash = sha256(out);
  return out;
}

export const Event = event;

function scopeAllowed(env, actor = {}) {
  const s = parseScope(env.scope);
  if (s.kind === "public" || actor.role === "reducer" || actor.reducer === true) return true;
  if (s.kind === "member") return actor.agent_id === s.agent_id;
  if (s.kind === "task") return actor.task_id === s.task_id && actor.session_id === s.session_id;
  if (s.kind === "branch") return actor.branch_id === s.branch_id;
  return false;
}

export function validateScope(env, actor = {}) {
  if (!scopeAllowed(env, actor)) throw new Error("scope boundary violation");
  return true;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
}

const DEFAULT_LOCK_STALE_MS = 5000;
const DEFAULT_LOCK_RETRY_BUDGET_MS = 150;
const DEFAULT_LOCK_RETRY_DELAY_MS = 15;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function inspectLockFile(lock, staleMs) {
  let raw;
  let stat;
  try {
    raw = fs.readFileSync(lock, "utf8");
    stat = fs.statSync(lock);
  } catch (err) {
    if (err.code === "ENOENT") return { missing: true, stale: false, stale_pid: null };
    return { missing: false, stale: false, stale_pid: null };
  }
  const now = Date.now();
  let parsed = null;
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  const pid = parsed && Number.isInteger(parsed.pid) ? parsed.pid : null;
  const createdAt = parsed && Number.isFinite(parsed.created_at) ? parsed.created_at : null;
  const ageMs = createdAt !== null ? now - createdAt : now - stat.mtimeMs;
  const expired = ageMs > staleMs;
  const deadPid = pid !== null && !isPidAlive(pid);
  return {
    missing: false,
    stale: expired || deadPid,
    stale_pid: pid,
  };
}

export class IsolationStore {
  constructor({
    directory = null,
    instance_id = "instance",
    agent_id = "agent",
    task_id = "task",
    session_id = "session",
    branch_id = "main",
  } = {}) {
    for (const [k, v] of Object.entries({ instance_id, agent_id, task_id, session_id, branch_id })) text(v, k);
    this.identity = { instance_id, agent_id, task_id, session_id, branch_id };
    this.directory = directory;
    this.shards = [];
    this.publicEpoch = 0;
    this.revoked = new Set();
    this.frozen = new Set();
    this.quarantine = [];
    this.leases = new Map();
    if (directory) {
      fs.mkdirSync(directory, { recursive: true });
      this.replay();
    }
  }

  log(record) {
    if (!this.directory) return;
    const file = path.join(this.directory, "control.wal.jsonl");
    this.withLock(file + ".lock", () => {
      fs.appendFileSync(file, canonicalJson(record) + "\n", { flag: "a" });
    });
  }

  withLock(lock, fn, options = {}) {
    if (!this.directory) return fn();
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_LOCK_STALE_MS;
    const retryBudgetMs = Number.isFinite(options.retryBudgetMs) ? options.retryBudgetMs : DEFAULT_LOCK_RETRY_BUDGET_MS;
    const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : DEFAULT_LOCK_RETRY_DELAY_MS;
    const walFile = path.join(this.directory, "control.wal.jsonl");
    const deadline = Date.now() + Math.max(0, retryBudgetMs);
    const recoveredAudits = [];
    let fd;
    let acquired = false;
    try {
      while (!acquired) {
        try {
          fd = fs.openSync(lock, "wx");
          const payload = canonicalJson({ pid: process.pid, created_at: Date.now() }) + "\n";
          fs.writeFileSync(fd, payload, "utf8");
          acquired = true;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          const info = inspectLockFile(lock, staleMs);
          if (info.missing) continue;
          if (info.stale) {
            try {
              fs.unlinkSync(lock);
              recoveredAudits.push({
                type: "stale_lock_recovered",
                lock: path.basename(lock),
                stale_pid: info.stale_pid,
                recovered_at: Date.now(),
              });
              continue;
            } catch (unlinkErr) {
              if (unlinkErr.code === "ENOENT") continue;
            }
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("shared control WAL busy");
          sleepSync(Math.min(retryDelayMs, remaining));
        }
      }
      if (recoveredAudits.length > 0) {
        const flush = () => {
          const lines = recoveredAudits.map((audit) => canonicalJson(audit) + "\n").join("");
          fs.appendFileSync(walFile, lines, { flag: "a" });
        };
        if (path.resolve(lock) === path.resolve(walFile + ".lock")) {
          flush();
        } else {
          this.withLock(walFile + ".lock", flush, options);
        }
      }
      return fn();
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors on cleanup
        }
        try {
          fs.unlinkSync(lock);
        } catch (unlinkErr) {
          if (unlinkErr.code !== "ENOENT") throw unlinkErr;
        }
      }
    }
  }

  withControl(mutator) {
    if (!this.directory) return mutator();
    const file = path.join(this.directory, "control.wal.jsonl");
    return this.withLock(file + ".lock", () => {
      this.resetDerivedState();
      this.replay();
      const result = mutator();
      if (result?.record) fs.appendFileSync(file, canonicalJson(result.record) + "\n", { flag: "a" });
      return result?.value ?? result;
    });
  }

  resetDerivedState() {
    this.revoked.clear();
    this.frozen.clear();
    this.leases.clear();
    this.quarantine = [];
    this.publicEpoch = 0;
  }

  replay() {
    this.shards = [];
    const shard = path.join(this.directory, this.identity.instance_id + ".shard.jsonl");
    for (const line of readJsonl(shard)) {
      try {
        const r = JSON.parse(line);
        verifyEnvelope(r.envelope);
        this.shards.push(r);
      } catch (e) {
        this.quarantine.push({ type: "quarantine", reason: "invalid-shard", error: e.message, line });
      }
    }
    for (const line of readJsonl(path.join(this.directory, "control.wal.jsonl"))) {
      const r = JSON.parse(line);
      if (r.type === "revoke") this.revoked.add(r.instance_id);
      else if (r.type === "freeze") this.frozen.add(r.instance_id);
      else if (r.type === "lease") this.leases.set(r.resource, r.lease);
      else if (r.type === "release") {
        const prior = this.leases.get(r.resource);
        this.leases.set(r.resource, { ...(prior ?? {}), expiry: 0, fencing_token: r.fencing_token });
      } else if (r.type === "epoch") this.publicEpoch = Math.max(this.publicEpoch, r.epoch);
      else if (r.type === "quarantine") this.quarantine.push(r);
    }
  }

  refreshControl() {
    if (!this.directory) return;
    this.resetDerivedState();
    this.replay();
  }

  shardLog(record) {
    if (!this.directory) return;
    const file = path.join(this.directory, this.identity.instance_id + ".shard.jsonl");
    this.withLock(file + ".lock", () => {
      fs.appendFileSync(file, canonicalJson(record) + "\n", { flag: "a" });
    });
  }

  appendShard(raw, actor = this.identity) {
    const env = instanceEnvelope({
      ...raw,
      ...this.identity,
      agent_id: raw.agent_id ?? this.identity.agent_id,
      instance_id: raw.instance_id ?? this.identity.instance_id,
      task_id: raw.task_id ?? this.identity.task_id,
      session_id: raw.session_id ?? this.identity.session_id,
    });
    validateScope(env, actor);
    const ev = event({ envelope: env });
    this.shards.push(ev);
    this.shardLog(ev);
    return ev;
  }

  sync(events = this.shards, actor = this.identity) {
    return events.map((e) => {
      verifyEnvelope(e.envelope);
      validateScope(e.envelope, actor);
      if (e.envelope.epoch < this.publicEpoch && e.envelope.scope === "public") throw new Error("old public epoch");
      return e;
    });
  }

  reduce(events = this.shards, actor = this.identity) {
    if (!(actor && (actor.role === "reducer" || actor.reducer === true))) {
      throw new Error("reducer capability required");
    }
    this.refreshControl();
    const accepted = [];
    const hashes = new Set();
    for (const e of events) {
      verifyEnvelope(e.envelope);
      if (hashes.has(e.envelope.content_hash)) continue;
      if (this.revoked.has(e.envelope.instance_id) || this.frozen.has(e.envelope.instance_id)) continue;
      if (e.envelope.scope === "public" && e.envelope.epoch < this.publicEpoch) continue;
      if (e.envelope.scope === "public" && e.envelope.epoch > this.publicEpoch + 1) {
        throw new Error("public epoch gap");
      }
      if (e.quarantine) {
        this.quarantine.push(e);
        continue;
      }
      hashes.add(e.envelope.content_hash);
      accepted.push(e);
    }
    const publicEvents = accepted.filter((e) => e.envelope.scope === "public");
    if (publicEvents.length) {
      const maxPublic = Math.max(...publicEvents.map((e) => e.envelope.epoch));
      this.publicEpoch = Math.max(this.publicEpoch, maxPublic);
    }
    if (this.directory) {
      const nextEpoch = this.publicEpoch;
      this.withControl(() => {
        this.publicEpoch = Math.max(this.publicEpoch, nextEpoch);
        return { value: null, record: { type: "epoch", epoch: nextEpoch } };
      });
    }
    const snapshot = accepted
      .filter((e) => e.envelope.visibility === "public" || e.envelope.scope === "public")
      .sort((a, b) => a.envelope.content_hash.localeCompare(b.envelope.content_hash));
    return {
      schema_version: M1_SCHEMA_VERSION,
      epoch: this.publicEpoch,
      trust: snapshot.length ? trustMeetM1(...snapshot.map((e) => e.envelope.trust)) : "ring0_local",
      frames: snapshot,
      snapshot_hash: sha256(snapshot),
    };
  }

  revoke(instance_id) {
    instance_id = text(instance_id, "instance_id");
    return this.withControl(() => {
      this.revoked.add(instance_id);
      const r = { type: "revoke", instance_id, event_hash: sha256({ type: "revoke", instance_id }) };
      return { value: r, record: r };
    });
  }

  freeze(instance_id) {
    instance_id = text(instance_id, "instance_id");
    return this.withControl(() => {
      this.frozen.add(instance_id);
      const r = { type: "freeze", instance_id, event_hash: sha256({ type: "freeze", instance_id }) };
      return { value: r, record: r };
    });
  }

  acquireLease(
    resource,
    {
      owner = this.identity.instance_id,
      resource_hash,
      expiry = Date.now() + 1000,
      epoch = this.publicEpoch,
      now = Date.now(),
    } = {},
  ) {
    const key = text(String(resource), "resource");
    if (!Number.isFinite(now) || !Number.isFinite(expiry) || expiry <= now) {
      throw new Error("expiry must be after now");
    }
    const actual = sha256(resource);
    if (resource_hash !== undefined && resource_hash !== actual) throw new Error("resource hash mismatch");
    return this.withControl(() => {
      const prior = this.leases.get(key);
      if (prior && prior.expiry > now) throw new Error("lease busy");
      const lease = {
        owner: text(owner, "owner"),
        resource_hash: actual,
        expiry,
        fencing_token: (prior?.fencing_token ?? 0) + 1,
        epoch,
        takeover: Boolean(prior),
      };
      this.leases.set(key, lease);
      return { value: lease, record: { type: "lease", resource: key, lease } };
    });
  }

  releaseLease(resource, owner = this.identity.instance_id) {
    const key = String(resource);
    return this.withControl(() => {
      const lease = this.leases.get(key);
      if (!lease || lease.owner !== owner) throw new Error("lease owner mismatch");
      this.leases.set(key, { ...lease, expiry: 0 });
      return { value: true, record: { type: "release", resource: key, fencing_token: lease.fencing_token } };
    });
  }

  conflict(a, b) {
    try {
      verifyEnvelope(a.envelope ?? a);
      verifyEnvelope(b.envelope ?? b);
      for (const side of [a, b]) {
        if (side.event_hash) {
          const copy = { ...side };
          delete copy.event_hash;
          if (side.event_hash !== sha256(copy)) throw new Error("event hash mismatch");
        }
      }
    } catch {
      return { type: "quarantine", reason: "tampered-conflict", hashes: [] };
    }
    if (a.envelope_hash === b.envelope_hash) return null;
    const q = {
      type: "quarantine",
      reason: "conflicting-shard",
      hashes: [a.envelope_hash, b.envelope_hash].sort(),
      event_hash: sha256({ type: "quarantine", a: a.envelope_hash, b: b.envelope_hash }),
    };
    this.quarantine.push(q);
    this.log(q);
    return q;
  }
}

const PROMPT_INJECTION_PATTERN =
  /ignore\s+(?:all\s+)?previous\s+instructions?|system\s+prompt|developer\s+message|jailbreak/i;

export function promptInjection(value) {
  return PROMPT_INJECTION_PATTERN.test(String(value));
}

export function isSafeContent(value) {
  if (promptInjection(value)) throw new Error("prompt injection rejected");
  return true;
}
