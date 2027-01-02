import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "./contracts.mjs";
import { TRUSTS, promptInjection } from "./m1-isolation.mjs";

export const M2_POLICY_SCHEMA_VERSION = "m2-policy-v0";
export const PRIVILEGE_LEVELS = Object.freeze(["P0", "P1", "P2", "P3"]);
export const ALL_PIPES = Object.freeze(["p0", "p1", "p2", "p3", "p4", "p5"]);
export const EXTERNAL_TRUST = "ring2_external";
export const POLICY_FILENAME = "aperture.policy.json";
export const CONTROL_FILENAME = "policy.control.jsonl";
export const PLAN_FILENAME = "policy.plan.json";

const DEFAULT_PIPES = Object.freeze(["p0", "p1"]);
const DEFAULT_MAX_PRIVILEGE = "P1";
const DEFAULT_FORK_BUDGETS = Object.freeze({
  tokens: 50000,
  turns: 32,
  timeout_ms: 120000,
  external_calls: 4,
});
const FORK_BUDGET_KEYS = Object.freeze(["tokens", "turns", "timeout_ms", "external_calls"]);
const KNOWN_FORK_FIELDS = Object.freeze([
  "allow_self_fork",
  "fork_max_depth",
  "fork_max_concurrency",
  "fork_readonly_sandbox",
  "fork_budgets",
]);
const KNOWN_POLICY_FIELDS = Object.freeze([
  "schema_version",
  "allow_dirs",
  "allow_endpoints",
  "max_privilege",
  "pipes",
  "occasion_profiles",
  "fork_guard",
  "collectors",
  "policy_hash",
]);
const MUTATING_ACTIONS = Object.freeze(["approve", "revoke", "policy_update", "slow_imprint", "scan", "sync"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX64 = /^[0-9a-f]{64}$/;
const SENSITIVE_BASENAME_PATTERNS = Object.freeze([
  /^\.env(\..+)?$/i,
  /\.env(?:\.[^\\/]+)?$/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /secret/i,
  /token/i,
  /credential/i,
]);
const SENSITIVE_QUERY_KEY = /(?:token|key|secret|credential|password|passwd|auth|session|signature)/i;

function safeText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${name} contains control characters`);
  return value.trim();
}

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

const SENSITIVE_PATH_PATTERNS = Object.freeze([
  /(?:^|[\\/])home[\\/]\.memory(?:[\\/]|$)/i,
  /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(?:^|[\\/])\.gnupg(?:[\\/]|$)/i,
  /(?:^|[\\/])\.?(?:secrets?|credentials?)(?:[\\/]|$)/i,
]);

export function isSensitiveTarget(target) {
  const text = String(target ?? "").replace(/[\\/]+$/, "");
  if (!text) return false;
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(text))) return true;
  const base = path.basename(text.split(/[\\/]/).pop());
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

export function pathInside(base, target) {
  const resolvedBase = path.resolve(base);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + path.sep);
}

export function normalizeEndpoint(raw) {
  const text = safeText(raw, "endpoint");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`invalid endpoint URL: ${text}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("endpoint must use http(s)");
  if (url.username || url.password) throw new Error("endpoint userinfo is forbidden");
  for (const [key] of url.searchParams) {
    if (SENSITIVE_QUERY_KEY.test(key)) throw new Error("endpoint carries sensitive query parameters");
  }
  return url.origin;
}

function normalizeAllowDirs(raw) {
  if (!Array.isArray(raw)) throw new Error("allow_dirs must be an array");
  const out = new Set();
  for (const entry of raw) {
    const text = safeText(entry, "allow_dirs entry");
    if (!path.isAbsolute(text)) throw new Error(`allow_dirs entries must be absolute paths: ${text}`);
    const resolved = path.resolve(text);
    if (isSensitiveTarget(resolved)) throw new Error(`allow_dirs must not reference a sensitive target: ${text}`);
    out.add(resolved);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

function normalizeAllowEndpoints(raw) {
  if (!Array.isArray(raw)) throw new Error("allow_endpoints must be an array");
  const out = new Set();
  for (const entry of raw) out.add(normalizeEndpoint(entry));
  return [...out].sort((a, b) => a.localeCompare(b));
}

function normalizeMaxPrivilege(raw) {
  if (!PRIVILEGE_LEVELS.includes(raw)) throw new Error(`invalid max_privilege: ${raw}`);
  return raw;
}

function normalizePipes(raw) {
  if (!Array.isArray(raw)) throw new Error("pipes must be an array");
  const out = new Set();
  for (const pipe of raw) {
    if (!ALL_PIPES.includes(pipe)) throw new Error(`unknown pipe: ${pipe}`);
    out.add(pipe);
  }
  return ALL_PIPES.filter((pipe) => out.has(pipe));
}

function normalizeOccasionProfiles(raw) {
  const value = raw === undefined ? { default: { slow_imprint: false } } : raw;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("occasion_profiles must be an object");
  }
  const out = {};
  for (const [name, profile] of Object.entries(value)) {
    safeText(name, "occasion profile name");
    if (profile === null || typeof profile !== "object" || Array.isArray(profile)) {
      throw new Error(`occasion profile ${name} must be an object`);
    }
    const clean = {};
    for (const [key, setting] of Object.entries(profile)) {
      if (CONTROL_CHARS.test(key) || (setting !== null && typeof setting === "object")) {
        throw new Error(`occasion profile ${name}.${key} must be a scalar`);
      }
      if (typeof setting === "string" && CONTROL_CHARS.test(setting)) {
        throw new Error(`occasion profile ${name}.${key} contains control characters`);
      }
      clean[key] = setting;
    }
    if ("slow_imprint" in clean && typeof clean.slow_imprint !== "boolean") {
      throw new Error(`occasion profile ${name}.slow_imprint must be a boolean`);
    }
    out[name] = clean;
  }
  return out;
}

function normalizeForkGuard(raw) {
  const value = raw === undefined ? {} : raw;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("fork_guard must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_FORK_FIELDS.includes(key)) {
      throw new Error(`unknown fork_guard field: ${key}`);
    }
  }
  if ("allow_self_fork" in value && typeof value.allow_self_fork !== "boolean") {
    throw new Error("allow_self_fork must be a boolean");
  }
  const allow_self_fork = value.allow_self_fork ?? false;
  const depth = value.fork_max_depth === undefined ? 1 : value.fork_max_depth;
  if (!Number.isInteger(depth) || depth < 0) throw new Error("fork_max_depth must be a non-negative integer");
  if (depth > 1) throw new Error("fork_max_depth must not exceed 1");
  const concurrencyRaw = value.fork_max_concurrency === undefined ? 2 : value.fork_max_concurrency;
  const concurrency = positiveInt(concurrencyRaw, "fork_max_concurrency");
  const readonlySandbox = value.fork_readonly_sandbox === undefined ? true : value.fork_readonly_sandbox;
  if (typeof readonlySandbox !== "boolean") throw new Error("fork_readonly_sandbox must be a boolean");
  if (allow_self_fork && readonlySandbox !== true) {
    throw new Error("fork_readonly_sandbox must be true whenever allow_self_fork is enabled");
  }
  const budgets = value.fork_budgets === undefined ? {} : value.fork_budgets;
  if (budgets === null || typeof budgets !== "object" || Array.isArray(budgets)) {
    throw new Error("fork_budgets must be an object");
  }
  for (const key of Object.keys(budgets)) {
    if (!FORK_BUDGET_KEYS.includes(key)) throw new Error(`unknown fork budget: ${key}`);
  }
  const fork_budgets = {};
  for (const key of FORK_BUDGET_KEYS) {
    fork_budgets[key] = positiveInt(budgets[key] ?? DEFAULT_FORK_BUDGETS[key], `fork_budgets.${key}`);
  }
  return {
    allow_self_fork,
    fork_max_depth: depth,
    fork_max_concurrency: concurrency,
    fork_readonly_sandbox: readonlySandbox,
    fork_budgets,
  };
}

function normalizeCollectorList(raw, name) {
  if (!Array.isArray(raw)) throw new Error(`collectors.${name} must be an array`);
  const out = [];
  for (const entry of raw) {
    const text = safeText(entry, `collectors.${name} entry`);
    if (CONTROL_CHARS.test(text)) throw new Error(`collectors.${name} entry contains control characters`);
    out.push(text);
  }
  return out;
}

function normalizeCollectors(raw) {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("collectors must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== "include" && key !== "exclude") throw new Error(`unknown collectors field: ${key}`);
  }
  const include = normalizeCollectorList(raw.include ?? [], "include");
  const exclude = normalizeCollectorList(raw.exclude ?? [], "exclude");
  for (const entry of include) {
    if (isSensitiveTarget(entry)) throw new Error(`collectors.include hard-denies sensitive credentials: ${entry}`);
  }
  return { include, exclude };
}

export function validatePolicy(raw = {}) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("policy must be an object");
  if (raw.schema_version !== undefined && raw.schema_version !== M2_POLICY_SCHEMA_VERSION) {
    throw new Error(`invalid policy schema_version: ${raw.schema_version}`);
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_POLICY_FIELDS.includes(key)) throw new Error(`unknown policy field: ${key}`);
  }
  const policy = {
    schema_version: M2_POLICY_SCHEMA_VERSION,
    allow_dirs: normalizeAllowDirs(raw.allow_dirs ?? []),
    allow_endpoints: normalizeAllowEndpoints(raw.allow_endpoints ?? []),
    max_privilege: normalizeMaxPrivilege(raw.max_privilege ?? DEFAULT_MAX_PRIVILEGE),
    pipes: normalizePipes(raw.pipes ?? DEFAULT_PIPES),
    occasion_profiles: normalizeOccasionProfiles(raw.occasion_profiles),
    fork_guard: normalizeForkGuard(raw.fork_guard),
  };
  const collectors = normalizeCollectors(raw.collectors);
  if (collectors) policy.collectors = collectors;
  policy.policy_hash = sha256(policy);
  return policy;
}

export function defaultPolicy(overrides = {}) {
  return validatePolicy(overrides);
}

export function loadPolicy(file) {
  if (!file || typeof file !== "string") throw new Error("policy file path is required");
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new Error(`policy file not found: ${resolved}`);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`policy file is not valid JSON: ${resolved}`);
  }
  return validatePolicy(raw);
}

function resolvePolicy(rawPolicy) {
  if (rawPolicy && typeof rawPolicy === "object" && HEX64.test(String(rawPolicy.policy_hash))) {
    const { policy_hash: provided, ...body } = rawPolicy;
    const normalized = validatePolicy(body);
    if (normalized.policy_hash !== provided) throw new Error("policy hash mismatch");
    return normalized;
  }
  return validatePolicy(rawPolicy);
}

export function evaluatePolicy(rawPolicy, request = {}) {
  const policy = resolvePolicy(rawPolicy);
  const reasons = [];
  const action = request.action ?? "access";
  const trust = request.trust;
  if (trust !== undefined && !TRUSTS.includes(trust)) reasons.push("invalid-trust");
  if (trust === EXTERNAL_TRUST && MUTATING_ACTIONS.includes(action)) reasons.push("external-trust-blocked");
  if (request.content !== undefined && promptInjection(request.content)) reasons.push("prompt-injection");
  if (request.slow_imprint === true) {
    const injectable = trust === EXTERNAL_TRUST || (request.content !== undefined && promptInjection(request.content));
    if (injectable) reasons.push("slow-imprint-blocked");
  }
  const target = request.dir !== undefined ? request.dir : request.path;
  if (target !== undefined) {
    const text = String(target);
    if (CONTROL_CHARS.test(text)) reasons.push("unsafe-path");
    else {
      const resolved = path.resolve(text);
      if (isSensitiveTarget(resolved)) reasons.push("sensitive-target");
      else if (!policy.allow_dirs.some((base) => pathInside(base, resolved))) reasons.push("directory-out-of-scope");
    }
  }
  if (request.endpoint !== undefined) {
    try {
      const origin = normalizeEndpoint(request.endpoint);
      if (!policy.allow_endpoints.includes(origin)) reasons.push("endpoint-not-allowed");
    } catch (error) {
      reasons.push(`endpoint-invalid: ${error.message}`);
    }
  }
  if (request.privilege !== undefined) {
    if (!PRIVILEGE_LEVELS.includes(request.privilege)) reasons.push("invalid-privilege");
    else if (PRIVILEGE_LEVELS.indexOf(request.privilege) > PRIVILEGE_LEVELS.indexOf(policy.max_privilege)) {
      reasons.push("privilege-escalation");
    }
  }
  if (request.pipe !== undefined && !policy.pipes.includes(request.pipe)) reasons.push("pipe-not-allowed");
  return { allowed: reasons.length === 0, reasons, action, policy_hash: policy.policy_hash };
}

export function assertPolicyAllowed(rawPolicy, request = {}) {
  const verdict = evaluatePolicy(rawPolicy, request);
  if (!verdict.allowed) throw new Error(`policy-denied: ${verdict.reasons.join("; ")}`);
  return verdict;
}

export function checkForkRequest(rawPolicy, request = {}) {
  const policy = resolvePolicy(rawPolicy);
  const guard = policy.fork_guard;
  const reasons = [];
  if (!guard.allow_self_fork) reasons.push("self-fork-disabled");
  const depth = request.depth === undefined ? 1 : request.depth;
  if (!Number.isInteger(depth) || depth < 1 || depth > guard.fork_max_depth) reasons.push("fork-depth-exceeded");
  if (request.readonly_sandbox !== true) reasons.push("fork-writable-side-effects");
  const concurrency = request.concurrency === undefined ? 1 : request.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1) reasons.push("invalid-fork-concurrency");
  else if (concurrency > guard.fork_max_concurrency) reasons.push("fork-concurrency-exceeded");
  const usage = request.usage === undefined ? {} : request.usage;
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) {
    throw new Error("fork usage must be an object");
  }
  for (const key of FORK_BUDGET_KEYS) {
    if (usage[key] === undefined) continue;
    if (!Number.isInteger(usage[key]) || usage[key] < 0) {
      reasons.push(`invalid-fork-budget: ${key}`);
      continue;
    }
    if (usage[key] > guard.fork_budgets[key]) reasons.push(`fork-budget-exceeded: ${key}`);
  }
  return { allowed: reasons.length === 0, reasons };
}

function safeStoreDir(storeDir) {
  if (!storeDir || typeof storeDir !== "string") throw new Error("storeDir is required");
  return path.resolve(storeDir);
}

export function controlPath(storeDir) {
  return path.join(safeStoreDir(storeDir), CONTROL_FILENAME);
}

function readControlRecords(storeDir) {
  const store = safeStoreDir(storeDir);
  const file = controlPath(store);
  if (!fs.existsSync(file)) return [];
  let realStore;
  let realFile;
  try {
    realStore = fs.realpathSync(store);
    realFile = fs.realpathSync(file);
  } catch {
    throw new Error("policy-denied: unresolvable control file path");
  }
  if (!pathInside(realStore, realFile) || isSensitiveTarget(realFile)) {
    throw new Error("policy-denied: control file escapes companion root");
  }
  return fs
    .readFileSync(realFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`corrupt control record at line ${index + 1}`);
      }
    });
}

export function loadControl(storeDir) {
  const state = { epoch: 0, revoked: new Set(), grants: new Map(), lastApproval: null };
  for (const record of readControlRecords(storeDir)) {
    const epoch = Number.isInteger(record.epoch) ? record.epoch : 0;
    state.epoch = Math.max(state.epoch, epoch);
    if (record.type === "approval") {
      state.grants.set(record.plan_hash, record);
      state.lastApproval = { policy_hash: record.policy_hash, plan_hash: record.plan_hash, epoch };
    } else if (record.type === "revoke") {
      state.revoked.add(record.target_id);
    }
  }
  if (state.lastApproval) {
    const approved = state.lastApproval;
    approved.revoked = state.revoked.has(approved.plan_hash) || state.revoked.has(approved.policy_hash);
  }
  return state;
}

function appendControlRecord(storeDir, record) {
  fs.mkdirSync(storeDir, { recursive: true });
  fs.appendFileSync(controlPath(storeDir), canonicalJson(record) + "\n", "utf8");
}

export function createPlan({ policy, currentEpoch = 0 } = {}) {
  if (!Number.isInteger(currentEpoch) || currentEpoch < 0) {
    throw new Error("currentEpoch must be a non-negative integer");
  }
  const normalized = validatePolicy(policy);
  const plan = {
    schema_version: M2_POLICY_SCHEMA_VERSION,
    kind: "policy-approval",
    policy: normalized,
    policy_hash: normalized.policy_hash,
    target_epoch: currentEpoch + 1,
  };
  const plan_hash = sha256(plan);
  return { plan, plan_hash, policy_hash: normalized.policy_hash, epoch: plan.target_epoch };
}

export function approvePlan({ storeDir, plan, planHash, actorTrust = "ring0_local", save = false } = {}) {
  if (!TRUSTS.includes(actorTrust)) throw new Error("invalid actor trust");
  if (actorTrust === EXTERNAL_TRUST) {
    throw new Error("policy-denied: ring2_external actors cannot approve policy changes");
  }
  if (promptInjection(actorTrust)) throw new Error("policy-denied: prompt injection in actor trust");
  const store = safeStoreDir(storeDir);
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) throw new Error("plan must be an object");
  if (typeof planHash !== "string" || !HEX64.test(planHash)) throw new Error("planHash must be a 64-char hex digest");
  const body = { ...plan };
  delete body.plan_hash;
  if (sha256(body) !== planHash) throw new Error("policy-denied: plan hash mismatch (tampered plan or plan_hash)");
  if (plan.schema_version !== M2_POLICY_SCHEMA_VERSION || plan.kind !== "policy-approval") {
    throw new Error("invalid plan envelope");
  }
  if (promptInjection(canonicalJson(plan.policy.allow_dirs)) || promptInjection(canonicalJson(plan.policy.pipes))) {
    throw new Error("policy-denied: prompt injection in plan content");
  }
  const normalized = validatePolicy(plan.policy);
  if (normalized.policy_hash !== plan.policy_hash) throw new Error("policy-denied: policy hash mismatch inside plan");
  const control = loadControl(store);
  if (control.revoked.has(planHash) || control.revoked.has(normalized.policy_hash)) {
    throw new Error("policy-denied: plan or policy already revoked");
  }
  if (!Number.isInteger(plan.target_epoch) || plan.target_epoch <= control.epoch) {
    throw new Error(`policy-denied: stale plan epoch ${plan.target_epoch} <= control epoch ${control.epoch}`);
  }
  const epoch = plan.target_epoch;
  const record = {
    type: "approval",
    plan_hash: planHash,
    policy_hash: normalized.policy_hash,
    grant_id: planHash,
    epoch,
    granted_at: new Date().toISOString(),
  };
  appendControlRecord(store, record);
  if (save) fs.writeFileSync(path.join(store, POLICY_FILENAME), canonicalJson(normalized) + "\n", "utf8");
  return { status: "approved", policy_hash: normalized.policy_hash, plan_hash: planHash, epoch, revoked: false };
}

export function revokeGrant({ storeDir, targetId, reason = "" } = {}) {
  const store = safeStoreDir(storeDir);
  const target = safeText(targetId, "targetId");
  if (!HEX64.test(target) && !/^[\w.-]+(?::[\w.-]+)?$/.test(target)) throw new Error("unsafe target id");
  const cleanReason = reason === undefined ? "" : String(reason);
  if (CONTROL_CHARS.test(cleanReason)) throw new Error("reason contains control characters");
  const control = loadControl(store);
  const epoch = control.epoch + 1;
  const record = {
    type: "revoke",
    target_id: target,
    reason: cleanReason,
    epoch,
    revoked_at: new Date().toISOString(),
  };
  appendControlRecord(store, record);
  const refreshed = loadControl(store);
  return {
    status: "revoked",
    policy_hash: refreshed.lastApproval ? refreshed.lastApproval.policy_hash : null,
    plan_hash: refreshed.lastApproval ? refreshed.lastApproval.plan_hash : null,
    epoch,
    revoked: true,
  };
}

export function assertGrantActive(storeDir, { policyHash, grantId, instanceId, epoch } = {}) {
  const control = loadControl(storeDir);
  for (const id of [policyHash, grantId, instanceId]) {
    if (id !== undefined && id !== null && control.revoked.has(id)) {
      throw new Error(`policy-denied: revoked target ${id}`);
    }
  }
  if (epoch !== undefined && epoch !== null) {
    if (!Number.isInteger(epoch) || epoch < 0) throw new Error("epoch must be a non-negative integer");
    if (epoch < control.epoch) throw new Error(`policy-denied: stale epoch ${epoch} < current epoch ${control.epoch}`);
  }
  return control;
}
