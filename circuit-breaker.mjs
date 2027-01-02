import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './contracts.mjs';
import { withFileLock } from './file-lock.mjs';
import { isSensitiveTarget, pathInside } from './m2-policy.mjs';

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

export const CIRCUIT_SCHEMA = 'ocerina-circuit-breaker-v1';

export const DEFAULT_CIRCUIT_OPTIONS = Object.freeze({
  failureThreshold: 3,
  baseCooldownMs: 30000,
  maxCooldownMs: 300000,
  halfOpenMaxProbes: 1,
});

function safeStateFile(companionDir, stateFile) {
  if (stateFile) return path.resolve(stateFile);
  if (!companionDir) return null;
  return path.join(path.resolve(companionDir), 'circuit-breaker.json');
}

function defaultEntry(key) {
  return {
    key,
    state: 'closed',
    consecutive_failures: 0,
    total_failures: 0,
    total_successes: 0,
    open_count: 0,
    open_until_ms: 0,
    half_open_in_flight: 0,
    last_error: null,
    last_failure_at: null,
    last_ok_at: null,
  };
}

function normalizeEntry(key, raw) {
  const base = defaultEntry(key);
  if (!raw || typeof raw !== 'object') return base;
  const state = ['closed', 'open', 'half_open'].includes(raw.state) ? raw.state : 'closed';
  return {
    key,
    state,
    consecutive_failures: Math.max(0, Number(raw.consecutive_failures) || 0),
    total_failures: Math.max(0, Number(raw.total_failures) || 0),
    total_successes: Math.max(0, Number(raw.total_successes) || 0),
    open_count: Math.max(0, Number(raw.open_count) || 0),
    open_until_ms: Math.max(0, Number(raw.open_until_ms) || 0),
    half_open_in_flight: 0,
    last_error: typeof raw.last_error === 'string' ? raw.last_error : null,
    last_failure_at: Number.isFinite(raw.last_failure_at) ? raw.last_failure_at : null,
    last_ok_at: Number.isFinite(raw.last_ok_at) ? raw.last_ok_at : null,
  };
}

function canReadStateFile(file, companionDir) {
  if (!file || !fs.existsSync(file)) return false;
  try {
    const realFile = fs.realpathSync(file);
    if (isSensitiveTarget(realFile)) return false;
    if (companionDir) {
      const realComp = fs.realpathSync(path.resolve(companionDir));
      if (!pathInside(realComp, realFile)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministic three-state circuit breaker (closed -> open -> half_open).
 * Strictly for availability degradation of optional probes/vaults; NEVER bypasses Hard Gates.
 */
export function createCircuitBreaker({
  failureThreshold = DEFAULT_CIRCUIT_OPTIONS.failureThreshold,
  baseCooldownMs = DEFAULT_CIRCUIT_OPTIONS.baseCooldownMs,
  maxCooldownMs = DEFAULT_CIRCUIT_OPTIONS.maxCooldownMs,
  halfOpenMaxProbes = DEFAULT_CIRCUIT_OPTIONS.halfOpenMaxProbes,
  nowFn = () => Date.now(),
  companionDir = null,
  stateFile = null,
  autoLoad = true,
} = {}) {
  const threshold = Math.max(1, Number(failureThreshold) || DEFAULT_CIRCUIT_OPTIONS.failureThreshold);
  const baseCd = Math.max(1, Number(baseCooldownMs) || DEFAULT_CIRCUIT_OPTIONS.baseCooldownMs);
  const maxCd = Math.max(baseCd, Number(maxCooldownMs) || DEFAULT_CIRCUIT_OPTIONS.maxCooldownMs);
  const maxProbes = Math.max(1, Number(halfOpenMaxProbes) || DEFAULT_CIRCUIT_OPTIONS.halfOpenMaxProbes);
  const targetFile = safeStateFile(companionDir, stateFile);
  const entries = new Map();
  const dirtyKeys = new Set();
  const deletedKeys = new Set();
  let clearedAll = false;

  function getOrCreate(rawKey) {
    const key = String(rawKey ?? '').trim();
    if (!key) throw new Error('circuit breaker requires non-empty key');
    let entry = entries.get(key);
    if (!entry) {
      entry = defaultEntry(key);
      entries.set(key, entry);
    }
    return entry;
  }

  function readDiskMap() {
    if (!canReadStateFile(targetFile, companionDir)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
      return parsed?.circuits && typeof parsed.circuits === 'object' ? parsed.circuits : {};
    } catch {
      return {};
    }
  }

  function load() {
    if (!canReadStateFile(targetFile, companionDir)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
      const mapObj = parsed?.circuits && typeof parsed.circuits === 'object' ? parsed.circuits : {};
      entries.clear();
      for (const [key, value] of Object.entries(mapObj)) {
        entries.set(key, normalizeEntry(key, value));
      }
      dirtyKeys.clear();
      deletedKeys.clear();
      clearedAll = false;
      return true;
    } catch {
      return false;
    }
  }

  function atomicRename(tmpFile, destFile) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpFile, destFile);
        return;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt === 3) throw err;
        Atomics.wait(WAIT_BUF, 0, 0, 5);
      }
    }
  }

  function save() {
    if (!targetFile) return false;
    const dir = path.dirname(targetFile);
    fs.mkdirSync(dir, { recursive: true });
    if (companionDir) {
      const realComp = fs.realpathSync(path.resolve(companionDir));
      const realDir = fs.realpathSync(dir);
      if (!pathInside(realComp, realDir)) {
        throw new Error('circuit breaker stateFile escapes companionDir');
      }
    }
    const lockFile = `${targetFile}.lock`;
    withFileLock(lockFile, () => {
      if (companionDir) {
        const realComp = fs.realpathSync(path.resolve(companionDir));
        const realDir = fs.realpathSync(dir);
        if (!pathInside(realComp, realDir)) {
          throw new Error('circuit breaker stateFile escapes companionDir');
        }
      }
      const merged = new Map();
      if (!clearedAll) {
        for (const [key, value] of Object.entries(readDiskMap())) {
          if (!deletedKeys.has(key)) merged.set(key, normalizeEntry(key, value));
        }
      }
      for (const [key, item] of entries.entries()) {
        if (dirtyKeys.has(key) || !merged.has(key)) {
          merged.set(key, { ...item, half_open_in_flight: 0 });
        }
      }
      entries.clear();
      const circuits = {};
      for (const key of [...merged.keys()].sort()) {
        const item = merged.get(key);
        entries.set(key, item);
        circuits[key] = { ...item, half_open_in_flight: 0 };
      }
      const payload = {
        schema_version: CIRCUIT_SCHEMA,
        updated_at_ms: nowFn(),
        options: {
          failure_threshold: threshold,
          base_cooldown_ms: baseCd,
          max_cooldown_ms: maxCd,
          half_open_max_probes: maxProbes,
        },
        circuits,
      };
      const tmpFile = `${targetFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmpFile, `${canonicalJson(payload)}\n`, { encoding: 'utf8', flag: 'wx' });
        atomicRename(tmpFile, targetFile);
      } catch (err) {
        try { fs.unlinkSync(tmpFile); } catch {}
        throw err;
      }
      dirtyKeys.clear();
      deletedKeys.clear();
      clearedAll = false;
    });
    return true;
  }

  function canExecute(key, nowMs = nowFn()) {
    const entry = getOrCreate(key);
    if (entry.state === 'closed') {
      return { allowed: true, state: 'closed', reason: null, retry_after_ms: 0 };
    }
    if (entry.state === 'open') {
      if (nowMs < entry.open_until_ms) {
        return {
          allowed: false,
          state: 'open',
          reason: 'circuit_open',
          retry_after_ms: Math.max(0, entry.open_until_ms - nowMs),
        };
      }
      entry.state = 'half_open';
      entry.half_open_in_flight = 0;
      dirtyKeys.add(entry.key);
    }
    if (entry.half_open_in_flight >= maxProbes) {
      return {
        allowed: false,
        state: 'half_open',
        reason: 'circuit_half_open_busy',
        retry_after_ms: Math.max(1, Math.min(1000, baseCd)),
      };
    }
    entry.half_open_in_flight += 1;
    return { allowed: true, state: 'half_open', reason: 'half_open_probe', retry_after_ms: 0 };
  }

  function recordSuccess(key, nowMs = nowFn()) {
    const entry = getOrCreate(key);
    entry.state = 'closed';
    entry.consecutive_failures = 0;
    entry.total_successes += 1;
    entry.open_count = 0;
    entry.open_until_ms = 0;
    entry.half_open_in_flight = 0;
    entry.last_error = null;
    entry.last_ok_at = nowMs;
    dirtyKeys.add(entry.key);
    deletedKeys.delete(entry.key);
    return { ...entry };
  }

  function recordFailure(key, reason = 'failure', nowMs = nowFn()) {
    const entry = getOrCreate(key);
    const wasHalfOpen = entry.state === 'half_open';
    entry.consecutive_failures += 1;
    entry.total_failures += 1;
    entry.last_error = String(reason ?? 'failure').slice(0, 240);
    entry.last_failure_at = nowMs;
    entry.half_open_in_flight = 0;
    if (wasHalfOpen || entry.consecutive_failures >= threshold) {
      entry.open_count += 1;
      const factor = 2 ** Math.min(10, entry.open_count - 1);
      const cooldown = Math.min(maxCd, baseCd * factor);
      entry.state = 'open';
      entry.open_until_ms = nowMs + cooldown;
    }
    dirtyKeys.add(entry.key);
    deletedKeys.delete(entry.key);
    return { ...entry };
  }

  function runSync(key, fn, { nowMs = nowFn(), fallback = null } = {}) {
    const gate = canExecute(key, nowMs);
    if (!gate.allowed) {
      return {
        ok: false,
        skipped: true,
        degraded_reason: gate.reason,
        state: gate.state,
        retry_after_ms: gate.retry_after_ms,
        value: fallback,
      };
    }
    try {
      const value = fn();
      recordSuccess(key, nowMs);
      return { ok: true, skipped: false, degraded_reason: null, state: 'closed', retry_after_ms: 0, value };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const next = recordFailure(key, msg, nowMs);
      return {
        ok: false,
        skipped: false,
        degraded_reason: next.state === 'open' ? 'circuit_opened' : 'probe_error',
        error: msg,
        state: next.state,
        retry_after_ms: Math.max(0, next.open_until_ms - nowMs),
        value: fallback,
      };
    }
  }

  async function run(key, fn, { nowMs = nowFn(), fallback = null } = {}) {
    const gate = canExecute(key, nowMs);
    if (!gate.allowed) {
      return {
        ok: false,
        skipped: true,
        degraded_reason: gate.reason,
        state: gate.state,
        retry_after_ms: gate.retry_after_ms,
        value: fallback,
      };
    }
    try {
      const value = await fn();
      recordSuccess(key, nowMs);
      return { ok: true, skipped: false, degraded_reason: null, state: 'closed', retry_after_ms: 0, value };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const next = recordFailure(key, msg, nowMs);
      return {
        ok: false,
        skipped: false,
        degraded_reason: next.state === 'open' ? 'circuit_opened' : 'probe_error',
        error: msg,
        state: next.state,
        retry_after_ms: Math.max(0, next.open_until_ms - nowMs),
        value: fallback,
      };
    }
  }

  function reset(key = null) {
    if (key == null) {
      entries.clear();
      dirtyKeys.clear();
      deletedKeys.clear();
      clearedAll = true;
    } else {
      const k = String(key);
      entries.delete(k);
      dirtyKeys.delete(k);
      deletedKeys.add(k);
    }
  }

  function snapshot(nowMs = nowFn()) {
    const circuits = {};
    const openKeys = [];
    for (const key of [...entries.keys()].sort()) {
      const e = entries.get(key);
      const effectiveState = e.state === 'open' && nowMs >= e.open_until_ms ? 'half_open' : e.state;
      const retryAfter = effectiveState === 'open' ? Math.max(0, e.open_until_ms - nowMs) : 0;
      if (effectiveState === 'open') openKeys.push(key);
      circuits[key] = { ...e, effective_state: effectiveState, retry_after_ms: retryAfter };
    }
    return {
      schema_version: CIRCUIT_SCHEMA,
      count: entries.size,
      open_count: openKeys.length,
      open_keys: openKeys,
      circuits,
    };
  }

  if (autoLoad) load();
  return {
    schema_version: CIRCUIT_SCHEMA,
    canExecute,
    recordSuccess,
    recordFailure,
    runSync,
    run,
    reset,
    snapshot,
    load,
    save,
  };
}

export function readCircuitSnapshotReadOnly(companionDir, { nowMs = Date.now() } = {}) {
  const breaker = createCircuitBreaker({ companionDir, autoLoad: true, nowFn: () => nowMs });
  return breaker.snapshot(nowMs);
}
