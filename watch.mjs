import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sha256 } from "./contracts.mjs";
import { commitCompanion, isPathNestedOrSame, policyGate } from "./m1-5-companion.mjs";
import { isSensitiveTarget, POLICY_FILENAME } from "./m2-policy.mjs";
import { isPrivatePath, sampleWatchPlugin } from "./plugins.mjs";
import {
  appendDriftLedger,
  appendRuntimeReceipt,
  readDriftLedger,
  readRuntimeReceipts,
} from "./reality-layer.mjs";

const SCHEMA = "watch-lease-v0";
const MAX_TTL = 4 * 3600_000;
const SELF = fileURLToPath(import.meta.url);
const leaseFile = (dir) => path.join(dir, "watch.lease.json");
const journalFile = (dir) => path.join(dir, "watch-journal.jsonl");
const lockFile = (dir) => path.join(dir, "watch.lock");
const iso = (ms = Date.now()) => new Date(ms).toISOString();

function duration(value, flag) {
  const match = /^(\d+)(s|m|h)?$/i.exec(value);
  const ms = match && Number(match[1]) * { s: 1000, m: 60000, h: 3600000 }[match[2]?.toLowerCase() ?? "s"];
  if (!ms || ms > MAX_TTL) throw new Error(flag + " requires a duration between 1s and 4h");
  return ms;
}

export function watchDuration(value, flag = "--ttl") {
  return duration(value, flag);
}

function integer(value, flag, min = 1) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > 2147483647) {
    throw new Error(flag + " requires an integer from " + min + " to 2147483647");
  }
  return Number(value);
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "EPERM") return true;
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function exitReason(lease, now = Date.now()) {
  if (now >= Date.parse(lease.expires_at)) return "ttl-expired";
  if (lease.parent_pid && !alive(lease.parent_pid)) return "parent-exited";
  if (now >= Date.parse(lease.last_delta_at ?? lease.started_at) + lease.idle_ttl_ms) return "idle-expired";
  return null;
}

function watchMode(lease) {
  if (!lease) return "none";
  return lease.watcher_pid === null ? "hook" : "detached";
}

function liveness(lease) {
  if (!lease) return "none";
  if (lease.status !== "active") return lease.status;
  if (exitReason(lease)) return "expired";
  if (lease.watcher_pid === null) return "hook-driven";
  return alive(lease.watcher_pid) ? "alive" : "stale";
}

function loadLease(dir) {
  const file = leaseFile(dir);
  if (!fs.existsSync(file)) return null;
  const lease = JSON.parse(fs.readFileSync(file, "utf8"));
  const ttl = Date.parse(lease.expires_at) - Date.parse(lease.started_at);
  if (lease.schema_version !== SCHEMA || !(ttl > 0 && ttl <= MAX_TTL) || !lease.lease_id) {
    throw new Error("invalid watch lease");
  }
  return lease;
}

function saveLease(dir, lease) {
  const tmp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(tmp, JSON.stringify(lease) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, leaseFile(dir));
  return lease;
}

// Serialize only mutations. An unchanged sample never creates even a transient lock.
export async function withWatchLock(dir, work) {
  const file = lockFile(dir);
  const deadline = Date.now() + 30000;
  while (true) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || Date.now() >= deadline) throw error;
      try {
        const owner = Number(fs.readFileSync(file, "utf8"));
        if (owner && !alive(owner)) fs.unlinkSync(file);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      await sleep(25);
    }
  }
  try {
    return await work();
  } finally {
    fs.unlinkSync(file);
  }
}

// Wait out a concurrent journal commit, without taking a write lock or repairing any state.
export async function readWatchSnapshot(dir, read) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!fs.existsSync(lockFile(dir))) {
      const rev = () => fs.statSync(leaseFile(dir), { throwIfNoEntry: false, bigint: true })?.mtimeNs;
      const before = rev();
      const result = read();
      if (!fs.existsSync(lockFile(dir)) && rev() === before) return result;
    }
    await sleep(30);
  }
  return read();
}

function physical(file) {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  if (parent === file) throw new Error("inaccessible watch root");
  return path.join(physical(parent), path.basename(file));
}

const excluded =
  /^(?:\.git|node_modules|\.memory|\.npmrc|\.netrc|\.docker|\.kube|\.azure|\.config|\.git-credentials)$/i;
const sensitive = /(?:^id_(?:rsa|ed25519|ecdsa|dsa)|\.(?:p12|pfx|jks)$|passwd|api[-_]?key|auth\.json|cookies?)/i;

function blocked(name) {
  return excluded.test(name) || sensitive.test(name) || isPrivatePath(name) || isSensitiveTarget(name) ||
    /[\x00-\x1f\x7f]/.test(name);
}

function guard({ business, companion, policy, policySearchDirs = null, ignoreBusinessPolicy = false }) {
  const real = fs.realpathSync(business);
  if ([business, real].some((dir) => dir.split(/[\\/]/).some(blocked))) {
    throw new Error("policy-denied: sensitive-private-target");
  }
  if (isPathNestedOrSame(business, companion) || isPathNestedOrSame(real, physical(companion))) {
    throw new Error("companion and business directories must be disjoint");
  }
  const meta = path.join(companion, "companion.json");
  if (fs.existsSync(meta) && JSON.parse(fs.readFileSync(meta, "utf8")).business_root !== business) {
    throw new Error("watch business directory does not match companion");
  }
  const searchDirs = (Array.isArray(policySearchDirs)
    ? policySearchDirs
    : ignoreBusinessPolicy ? [companion] : [companion, business]).map((dir) => path.resolve(dir));
  const policyPath = policy ?? searchDirs.map((dir) => path.join(dir, POLICY_FILENAME)).find(fs.existsSync);
  if (policyPath) policyGate({ companion, policy: policyPath }, "scan", { dir: business, pipe: "p3" });
  return policyPath ?? null;
}

function fingerprintFiles(business, interrupted) {
  const files = Object.create(null);
  const buffer = Buffer.allocUnsafe(65536);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (interrupted()) return;
      if (entry.isSymbolicLink() || blocked(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) continue;
          const hash = createHash("sha256");
          let size;
          while ((size = fs.readSync(fd, buffer, 0, buffer.length, null))) {
            if (interrupted()) return;
            hash.update(buffer.subarray(0, size));
          }
          files[path.relative(business, full).split(path.sep).join("/")] = hash.digest("hex");
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };
  walk(business);
  return files;
}

async function sample(lease, companion) {
  const plugins = Object.create(null);
  let nextCheck = 0;
  const interrupted = () => {
    if (Date.now() < nextCheck) return false;
    nextCheck = Date.now() + 100;
    if (exitReason(lease)) return true;
    if (!lease.ticks) return false;
    const current = loadLease(companion);
    return current?.lease_id !== lease.lease_id || current.status !== "active";
  };
  const files = fingerprintFiles(lease.business_dir, interrupted);
  for (const id of lease.plugins) {
    if (interrupted()) break;
    const request = {
      business_dir: lease.business_dir,
      session_id: lease.session_id,
      budget_ms: Math.min(750, Math.max(1, Date.parse(lease.expires_at) - Date.now())),
    };
    try {
      plugins[id] = await sampleWatchPlugin(id, request, companion);
    } catch {
      plugins[id] = "unavailable";
    }
  }
  return { files, plugins };
}

function changed(previous, next) {
  return Object.keys(next).filter((key) => !Object.hasOwn(previous, key) || previous[key] !== next[key]).sort();
}

function fileDriftEvents(previous, next, observedAt) {
  const names = [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort();
  return names.flatMap((name) => {
    const oldHash = previous[name] ?? null;
    const newHash = next[name] ?? null;
    if (oldHash === newHash) return [];
    const kind = oldHash === null ? "created" : newHash === null ? "removed" : "changed";
    return [{
      path: name,
      kind,
      drift_reason: `file-${kind}`,
      old_hash: oldHash,
      new_hash: newHash,
      observed_at: observedAt,
    }];
  });
}

function delta(lease, next) {
  const { files, plugins } = lease.snapshot;
  const at = iso();
  return {
    schema_version: "watch-delta-v0",
    lease_id: lease.lease_id,
    tick: lease.ticks + 1,
    at,
    changed_files: changed(files, next.files),
    removed_files: Object.keys(files).filter((key) => !Object.hasOwn(next.files, key)).sort(),
    drift_events: fileDriftEvents(files, next.files, at),
    plugin_deltas: changed(plugins, next.plugins).map((id) => ({ plugin: id, result: next.plugins[id] })),
  };
}

function publicLease(lease) {
  if (!lease) return null;
  const { snapshot, policy, policy_search_dirs, ignore_business_policy, ...fields } = lease;
  return fields;
}

function lastWatchReceipt(companion) {
  const receipts = readRuntimeReceipts(companion);
  for (let i = receipts.length - 1; i >= 0; i -= 1) {
    const event = receipts[i]?.event;
    if (event === "watch_start" || event === "watch_tick" || event === "watch_stop") return receipts[i];
  }
  return null;
}

function watchStateChanged(companion, lease, currentLiveness = liveness(lease)) {
  const last = lastWatchReceipt(companion);
  if (!last) return Boolean(lease);
  return last.lease_id !== (lease?.lease_id ?? null) ||
    last.liveness !== currentLiveness ||
    last.status !== (lease?.status ?? "inactive");
}

function journalLines(dir) {
  const file = journalFile(dir);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

function formatShortDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return rem ? `${hr}h${rem}m` : `${hr}h`;
}

function lastChangedFiles(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const rec = JSON.parse(lines[i]);
      const modified = Array.isArray(rec?.changed_files) ? rec.changed_files : [];
      const removed = Array.isArray(rec?.removed_files) ? rec.removed_files : [];
      if (modified.length || removed.length) {
        return [...new Set([...modified, ...removed])].sort();
      }
      if (Array.isArray(rec?.changed_files) || Array.isArray(rec?.removed_files)) return [];
    } catch {
      // skip malformed line
    }
  }
  return [];
}

export function watcherInfo(companion, lease = loadLease(companion)) {
  const ttlLeftMs = lease?.status === "active" ? Math.max(0, Date.parse(lease.expires_at) - Date.now()) : 0;
  const lines = journalLines(companion);
  const driftLedger = readDriftLedger(companion);
  const runtimeReceipts = readRuntimeReceipts(companion);
  return {
    mode: watchMode(lease),
    status: lease?.status ?? "inactive",
    liveness: liveness(lease),
    lease_id: lease?.lease_id ?? null,
    pid: lease?.watcher_pid ?? null,
    ttl_left: formatShortDuration(ttlLeftMs),
    ttl_left_ms: ttlLeftMs,
    plugins: lease?.plugins ?? [],
    ticks: lease?.ticks ?? 0,
    journal_entries: lines.length,
    last_changed: lastChangedFiles(lines),
    drift_ledger_entries: driftLedger.length,
    last_drift: driftLedger.at(-1) ?? null,
    runtime_receipts: runtimeReceipts.length,
    last_runtime_receipt: runtimeReceipts.at(-1) ?? null,
    stop_reason: lease?.stop_reason ?? null,
  };
}

export function watchStatus({ companion }) {
  const lease = loadLease(companion);
  const info = watcherInfo(companion, lease);
  return { operation: "watch-status", ...info, lease: publicLease(lease), side_effects_performed: [] };
}

export function vaultGcPlan({ vaultRoot }) {
  const root = path.resolve(vaultRoot);
  const orphanVaults = [];
  const incompleteVaults = [];
  const staleLeases = [];
  let vaultsScanned = 0;
  let healthyVaults = 0;
  if (fs.existsSync(root)) {
    const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      vaultsScanned += 1;
      const dir = path.join(root, entry.name);
      const metaPath = path.join(dir, "companion.json");
      let businessRoot = null;
      let vaultHealthy = true;
      if (!fs.existsSync(metaPath)) {
        incompleteVaults.push({ vault_dir: dir, reason: "missing-companion-meta" });
        vaultHealthy = false;
      } else {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          businessRoot = typeof meta.business_root === "string" ? meta.business_root : null;
          if (!businessRoot || !fs.existsSync(businessRoot)) {
            orphanVaults.push({ vault_dir: dir, business_root: businessRoot, reason: "business-root-missing" });
            vaultHealthy = false;
          }
        } catch {
          incompleteVaults.push({ vault_dir: dir, reason: "invalid-companion-meta" });
          vaultHealthy = false;
        }
      }
      try {
        const lease = loadLease(dir);
        if (lease && liveness(lease) === "stale") {
          staleLeases.push({
            vault_dir: dir,
            business_root: businessRoot ?? lease.business_dir ?? null,
            lease_id: lease.lease_id,
            pid: lease.watcher_pid,
            liveness: "stale",
          });
          vaultHealthy = false;
        }
      } catch {
        // ignore unreadable lease in read-only audit
      }
      if (vaultHealthy) healthyVaults += 1;
    }
  }
  const steps = [
    ...orphanVaults.map((v) => `archive or remove orphan vault ${v.vault_dir} (missing ${v.business_root})`),
    ...incompleteVaults.map((v) => `inspect or remove incomplete vault ${v.vault_dir} (${v.reason})`),
    ...staleLeases.map((s) => `run watch stop or restart lease in ${s.vault_dir} (stale pid ${s.pid})`),
  ];
  return {
    operation: "vault-gc-plan",
    read_only: true,
    vault_root: root,
    vaults_scanned: vaultsScanned,
    healthy_vaults: healthyVaults,
    orphan_vaults: orphanVaults,
    incomplete_vaults: incompleteVaults,
    stale_leases: staleLeases,
    steps,
    side_effects_performed: [],
  };
}

function finish(companion, lease, reason) {
  const stoppedReasons = new Set(["manual-stop", "sample-failed", "stale-replaced"]);
  const status = stoppedReasons.has(reason) ? "stopped" : "expired";
  return saveLease(companion, { ...lease, status, stop_reason: reason, stopped_at: iso() });
}

export async function watchStart(options) {
  const { business, companion, detached = false } = options;
  const ttl = duration(options.ttl ?? "30m", "--ttl");
  const idle = duration(options.idleTtl ?? "10m", "--idle-ttl");
  const interval = integer(options.intervalMs ?? 1000, "--interval-ms", 50);
  const parent = options.untilPid === undefined ? null : integer(options.untilPid, "--until-pid");
  const plugins = [...new Set(options.plugins ?? [])];
  if (plugins.some((id) => !/^[\w.-]+$/.test(id) || blocked(id))) throw new Error("invalid watch plugin id");
  const ignoreBusinessPolicy = options.ignoreBusinessPolicy === true;
  const policySearchDirs = Array.isArray(options.policySearchDirs)
    ? options.policySearchDirs.map((dir) => path.resolve(dir))
    : null;
  const policy = guard({ ...options, policySearchDirs, ignoreBusinessPolicy });
  fs.mkdirSync(companion, { recursive: true });
  return withWatchLock(companion, async () => {
    const prior = loadLease(companion);
    let replacedStale = null;
    if (prior?.status === "active" && !exitReason(prior)) {
      if (liveness(prior) === "stale") {
        finish(companion, prior, "stale-replaced");
        replacedStale = prior.lease_id;
      } else {
        throw new Error("watch already active, use watch stop first");
      }
    }
    commitCompanion({ business, companion, message: "watch lease baseline" });
    const now = Date.now();
    const lease = {
      schema_version: SCHEMA,
      lease_id: randomUUID(),
      session_id: options.session ?? "watch",
      business_dir: business,
      watcher_pid: null,
      parent_pid: parent,
      plugins,
      policy,
      ...(ignoreBusinessPolicy ? { ignore_business_policy: true } : {}),
      ...(policySearchDirs ? { policy_search_dirs: policySearchDirs } : {}),
      started_at: iso(now),
      expires_at: iso(now + ttl),
      idle_ttl_ms: idle,
      interval_ms: interval,
      status: "active",
      stop_reason: null,
      ticks: 0,
      last_delta_at: null,
      last_fingerprint: null,
    };
    if (!exitReason(lease)) {
      lease.snapshot = await sample(lease, companion);
      lease.last_fingerprint = sha256(lease.snapshot);
      lease.ticks = 1;
    }
    const reason = exitReason(lease);
    if (reason) {
      finish(companion, lease, reason);
    } else {
      if (detached) {
        const child = spawn(process.execPath, [SELF, companion, lease.lease_id], {
          detached: true, stdio: "ignore", shell: false, windowsHide: true,
        });
        await new Promise((resolve, reject) => child.once("error", reject).once("spawn", resolve));
        child.unref();
        lease.watcher_pid = child.pid;
      }
      saveLease(companion, lease);
    }
    const current = publicLease(loadLease(companion));
    appendRuntimeReceipt(companion, {
      event: "watch_start",
      state: current?.status === "active" ? "alive" : current?.status ?? "inactive",
      status: current?.status ?? "inactive",
      liveness: liveness(current),
      lease_id: current?.lease_id ?? null,
      session_id: current?.session_id ?? null,
      tick: current?.ticks ?? 0,
      reason: current?.stop_reason ?? null,
      idempotency_key: `watch_start:${current?.lease_id ?? "none"}`,
    });
    const runtimeCommit = commitCompanion({ business, companion, message: "watch lease start receipt" }).commit;
    return {
      operation: "watch-start",
      mode: watchMode(current),
      liveness: liveness(current),
      detached,
      ...(replacedStale ? { replaced_stale_lease: replacedStale } : {}),
      commit: runtimeCommit,
      ...current,
      lease: current,
    };
  });
}

function tickResult(lease, record = null, commit = null, effects = null) {
  return {
    operation: "watch-tick",
    status: lease?.status ?? "inactive",
    active: lease?.status === "active",
    reason: lease?.stop_reason ?? null,
    ticks: lease?.ticks ?? 0,
    changed: Boolean(record),
    delta: record,
    commit,
    side_effects_performed: effects ?? (record ? ["companion watch journal", "companion watch lease"] : []),
  };
}

export async function watchTick({
  business,
  companion,
  policy,
  owner,
  policySearchDirs = null,
  ignoreBusinessPolicy = false,
}) {
  const lease = loadLease(companion);
  if (lease?.status !== "active") {
    const currentLiveness = liveness(lease);
    if (watchStateChanged(companion, lease, currentLiveness)) {
      appendRuntimeReceipt(companion, {
        event: "watch_tick",
        state: lease?.status ?? "inactive",
        status: lease?.status ?? "inactive",
        liveness: currentLiveness,
        lease_id: lease?.lease_id ?? null,
        session_id: lease?.session_id ?? null,
        tick: lease?.ticks ?? 0,
        reason: lease?.stop_reason ?? null,
      });
    }
    return tickResult(lease);
  }
  if (owner && (lease.lease_id !== owner || lease.watcher_pid !== process.pid)) return tickResult(null);
  if (business !== lease.business_dir) throw new Error("watch business directory mismatch");
  let next;
  let hash;
  if (!exitReason(lease)) {
    guard({
      business,
      companion,
      policy: lease.policy ?? policy,
      policySearchDirs: policySearchDirs ?? lease.policy_search_dirs ?? null,
      ignoreBusinessPolicy: ignoreBusinessPolicy || lease.ignore_business_policy === true,
    });
    next = await sample(lease, companion);
    hash = sha256(next);
    if (hash === lease.last_fingerprint && !exitReason(lease)) {
      const currentLiveness = liveness(lease);
      if (watchStateChanged(companion, lease, currentLiveness)) {
        appendRuntimeReceipt(companion, {
          event: "watch_tick",
          state: "alive",
          status: lease.status,
          liveness: currentLiveness,
          lease_id: lease.lease_id,
          session_id: lease.session_id,
          tick: lease.ticks,
          reason: null,
        });
      }
      return tickResult(lease);
    }
  }
  // Another tick, stop, or replacement may have won while the scan or plugin was in flight.
  return withWatchLock(companion, () => {
    const current = loadLease(companion);
    if (current?.lease_id !== lease.lease_id || current.status !== "active" || current.ticks !== lease.ticks) {
      return tickResult(current);
    }
    const reason = exitReason(current);
    if (reason) {
      const finished = finish(companion, current, reason);
      const currentLiveness = liveness(finished);
      if (watchStateChanged(companion, finished, currentLiveness)) {
        appendRuntimeReceipt(companion, {
          event: "watch_tick",
          state: finished.status,
          status: finished.status,
          liveness: currentLiveness,
          lease_id: finished.lease_id,
          session_id: finished.session_id,
          tick: finished.ticks,
          reason: finished.stop_reason,
        });
      }
      return tickResult(finished, null, null, ["companion watch lease"]);
    }
    if (!next) return tickResult(current);
    const record = delta(current, next);
    const file = journalFile(companion);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe watch journal");
    fs.appendFileSync(file, JSON.stringify(record) + "\n");
    appendDriftLedger(companion, {
      lease_id: record.lease_id,
      tick: record.tick,
      observed_at: record.at,
      events: record.drift_events,
    });
    const updated = {
      ...current,
      ticks: record.tick,
      last_delta_at: record.at,
      last_fingerprint: hash,
      snapshot: next,
    };
    const saved = saveLease(companion, updated);
    appendRuntimeReceipt(companion, {
      event: "watch_tick",
      state: "alive",
      status: saved.status,
      liveness: liveness(saved),
      lease_id: saved.lease_id,
      session_id: saved.session_id,
      tick: saved.ticks,
      reason: null,
    });
    const { commit } = commitCompanion({ business, companion, message: "watch lease delta" });
    return tickResult(saved, record, commit);
  });
}

export async function watchStop({ companion, business = null }) {
  const lease = loadLease(companion);
  if (!lease) return { operation: "watch-stop", status: "inactive", stopped: false, side_effects_performed: [] };
  let wrote = false;
  const stopped = await withWatchLock(companion, () => {
    const current = loadLease(companion);
    if (current?.lease_id !== lease.lease_id) throw new Error("watch lease changed");
    if (current.status !== "active") return current;
    wrote = true;
    return finish(companion, current, "manual-stop");
  });
  // The stopped lease is the signal. Never send an OS termination signal to a possibly recycled PID.
  const deadline = Date.now() + 3000;
  while (alive(stopped.watcher_pid) && Date.now() < deadline) await sleep(40);
  appendRuntimeReceipt(companion, {
    event: "watch_stop",
    state: stopped.status,
    status: stopped.status,
    liveness: liveness(stopped),
    lease_id: stopped.lease_id,
    session_id: stopped.session_id,
    tick: stopped.ticks,
    reason: stopped.stop_reason,
  });
  const commit = business ? commitCompanion({ business, companion, message: "watch lease stop receipt" }).commit : null;
  return {
    operation: "watch-stop",
    status: stopped.status,
    stopped: stopped.status === "stopped",
    exit_confirmed: !alive(stopped.watcher_pid),
    ...(commit ? { commit } : {}),
    lease: publicLease(stopped),
    side_effects_performed: wrote ? ["companion watch lease"] : [],
  };
}

export async function runDetached(companion, owner) {
  const startup = Date.now() + 5000;
  let nextTick = 0;
  while (true) {
    const lease = loadLease(companion);
    if (lease?.lease_id !== owner || lease.watcher_pid !== process.pid) {
      if (nextTick || Date.now() >= startup || !fs.existsSync(lockFile(companion))) return;
      await sleep(30);
      continue;
    }
    if (lease.status !== "active") return;
    nextTick ||= Date.parse(lease.started_at) + lease.interval_ms;
    const now = Date.now();
    if (now >= nextTick || exitReason(lease)) {
      try {
        const result = await watchTick({ business: lease.business_dir, companion, owner });
        if (!result.active) return;
      } catch (error) {
        if (error.code !== "ENOENT" || !fs.existsSync(lease.business_dir)) {
          await withWatchLock(companion, () => {
            const current = loadLease(companion);
            if (current?.lease_id === owner && current.watcher_pid === process.pid && current.status === "active") {
              finish(companion, current, "sample-failed");
            }
          });
          return;
        }
      }
      nextTick = Date.now() + lease.interval_ms;
      continue;
    }
    const idle = Date.parse(lease.last_delta_at ?? lease.started_at) + lease.idle_ttl_ms;
    const wake = Math.min(nextTick, idle, Date.parse(lease.expires_at));
    await sleep(Math.max(1, Math.min(200, wake - now)));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF && process.argv.length === 4) {
  await runDetached(process.argv[2], process.argv[3]);
}
