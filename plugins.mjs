import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { sha256 } from "./contracts.mjs";
import { TRUSTS, promptInjection } from "./m1-isolation.mjs";
import { isSensitiveTarget } from "./m2-policy.mjs";
import { appendReceipt } from "./projector.mjs";
import { commitCompanion } from "./m1-5-companion.mjs";
import { normalizeGenericOutput, rankProbePackets } from "./probe-adapters.mjs";

export const PLUGIN_SCHEMA = "component-manifest-v0";
export const PLUGIN_SLOTS = Object.freeze(["pipe", "advisor"]);
export const TRANSPORTS = Object.freeze(["stdio-oneshot", "stdio-jsonrpc", "local-http"]);
export const MEMORY_PROBE_PURPOSE = "memory_probe";
export const MEMORY_TRIGGERS = Object.freeze(["cross_day", "novel_term", "conflict"]);
const PURPOSES = Object.freeze([MEMORY_PROBE_PURPOSE]);
const SENSITIVE_KEY_NAMES = Object.freeze([
  "api[_-]?key", "apikey", "access[_-]?token", "refresh[_-]?token", "id[_-]?token",
  "auth[_-]?token", "token", "secret", "client[_-]?secret", "password", "passwd",
  "credential", "credentials", "private[_-]?key", "authorization",
]);
const SENSITIVE_KEY_PATTERN = new RegExp("^(?:" + SENSITIVE_KEY_NAMES.join("|") + ")$", "i");
const PRIVATE_PATH_SEGMENT_PATTERNS = Object.freeze([
  /^\.env(?:\.[a-z0-9._-]+)*$/i,
  /^\.ssh$/i,
  /^\.gnupg$/i,
  /^\.aws$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.git-credentials$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /^(?:api[_-]?key|private[_-]?key|credentials?)$/i,
  /^(?:secrets?|passwords?|tokens?|api[_-]?key|private[_-]?key|credentials?)(?:\.[a-z0-9_-]+)+$/i,
  /\.(?:pem|key|p12|pfx|jks)$/i,
]);
const CREDENTIAL_PATTERNS = Object.freeze([
  /(?:^|[^a-z0-9_-])sk-[a-z0-9_-]{3,}/i,
  /ghp_[a-z0-9]{3,}/i,
  /AIza[0-9A-Za-z_-]{3,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{3,}=*/i,
  new RegExp(
    [
      "(?:^|[^a-z0-9_])(?:",
      "api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token",
      "|token|client[_-]?secret|secret|password|passwd|credential|private[_-]?key",
      ")\\s*[:=]\\s*[\"']?[^\\s\"',;]+",
    ].join(""),
    "i",
  ),
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]);
const SENSITIVE_TEXT_PATH_PATTERNS = Object.freeze([
  /(?:^|[\\/])home[\\/]\.memory(?:[\\/]|$)/i,
  /(?:^|[^a-z0-9_])\.env(?:\.[a-z0-9_-]+)?(?:[^a-z0-9_]|$)/i,
  /(?:^|[\\/])\.(?:ssh|gnupg|aws)(?:[\\/]|$)/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?(?:[\\/]|$)/i,
]);

function asObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

export function isPrivatePath(value) {
  const raw = String(value ?? "").replaceAll("\\", "/").trim();
  if (!raw) return false;
  return raw.toLowerCase().split("/").filter(Boolean).some((segment) =>
    PRIVATE_PATH_SEGMENT_PATTERNS.some((pattern) => pattern.test(segment)));
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY_PATTERN.test(String(key ?? "").trim());
}

function isSensitiveContentText(value) {
  const text = String(value ?? "");
  if (!text) return false;
  if (isPrivatePath(text)) return true;
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (SENSITIVE_TEXT_PATH_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return false;
}

const CREDENTIAL_REDACTION = "[redacted-credential]";

function redactCredentialString(value) {
  let text = String(value ?? "");
  for (const pattern of CREDENTIAL_PATTERNS) {
    text = text.replace(pattern, CREDENTIAL_REDACTION);
  }
  return text;
}

function sensitiveEntryHit(key, value) {
  if (isSensitiveKey(key)) return true;
  if (typeof value === "string") return isSensitiveContentText(value);
  if (Array.isArray(value)) return value.some((item) => sensitiveEntryHit("", item));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([entryKey, entryValue]) =>
      sensitiveEntryHit(entryKey, entryValue));
  }
  return false;
}

function privatePacketFieldHit(key, value) {
  if (isSensitiveKey(key)) return true;
  if (typeof value === "string") {
    if (key === "source_uri" || key === "uri" || key === "path") return isPrivatePath(value);
    return isSensitiveContentText(value);
  }
  if (Array.isArray(value)) return value.some((item) => privatePacketFieldHit(key, item));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([entryKey, entryValue]) =>
      privatePacketFieldHit(entryKey, entryValue));
  }
  return false;
}

export function isMemoryProbeManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
  if (manifest.purpose === MEMORY_PROBE_PURPOSE) return true;
  const caps = manifest.capabilities;
  if (Array.isArray(caps)) return caps.includes(MEMORY_PROBE_PURPOSE);
  if (caps && typeof caps === "object") return caps[MEMORY_PROBE_PURPOSE] === true;
  return false;
}

function absence(manifest, reason, costMs = 0) {
  const source = manifest?.id ?? manifest?.name ?? "plugin";
  return {
    packets: [
      {
        kind: "absence",
        status: "degraded",
        message: "[ABSENCE] degraded",
        source,
        reason,
      },
    ],
    proposals: [],
    provenance: [{ source, status: "degraded", reason }],
    cost_ms: Math.max(0, Math.round(costMs)),
  };
}

function filterPrivatePackets(packets, options = {}) {
  const kept = [];
  const filtered = [];
  const consentBoundary = options.consentBoundary === true;
  for (const packet of packets) {
    if (!packet || typeof packet !== "object" || Array.isArray(packet)) continue;
    const privateHit = Object.entries(packet).some(([key, item]) => privatePacketFieldHit(key, item));
    const credentialHit = CREDENTIAL_PATTERNS.some((pattern) => pattern.test(safeJson(packet)));
    if (privateHit && !consentBoundary) {
      filtered.push({ reason: "privacy-sensitive-source", kind: typeof packet.kind === "string" ? packet.kind : null });
    } else {
      kept.push(credentialHit ? sanitizeMemoryValue(packet) : packet);
    }
  }
  return { kept, filtered };
}

function firstString(...values) {
  for (const value of values) if (typeof value === "string" && value.trim()) return value;
  return "";
}

function firstRef(...values) {
  for (const value of values) {
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return String(value);
  }
  return "";
}

function pointerPart(value) {
  const cleaned = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  let out = "";
  for (const ch of cleaned) out += ch.codePointAt(0) > 0x7f || /[A-Za-z0-9._~-]/.test(ch)
    ? ch : encodeURIComponent(ch);
  out = out.replace(/\.{2,}/g, (run) => Array.from(run, () => "%2E").join(""));
  return out === "." ? "%2E" : out;
}

function normalizedMemoryText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

const MAX_PACKET_BYTES = 64 * 1024;
const MAX_PROVIDER_OUTPUT_BYTES = 4 * 1024 * 1024;

function capPackets(packets) {
  const kept = [];
  const filtered = [];
  for (const packet of packets) {
    const bytes = Buffer.byteLength(safeJson(packet), "utf8");
    if (bytes > MAX_PACKET_BYTES) filtered.push({ reason: "over_limit_dropped", bytes });
    else kept.push(packet);
  }
  return { kept, filtered };
}

function normalizeGeneric(raw, manifest, costMs, root, options) {
  const generic = normalizeGenericOutput(raw, manifest, costMs, root);
  if (!generic) return null;
  if (manifest.kind !== "pipe") return generic;
  const filteredPrivate = filterPrivatePackets(generic.packets, options);
  const capped = capPackets(filteredPrivate.kept);
  return {
    ...generic,
    packets: capped.kept,
    ...(filteredPrivate.filtered.length || capped.filtered.length
      ? { filtered: [...filteredPrivate.filtered, ...capped.filtered] } : {}),
  };
}

function normalizeOutput(raw, manifest, costMs, options = {}) {
  if (Array.isArray(raw)) return normalizeGeneric(raw, manifest, costMs, {}, options);
  const value = asObject(raw, "plugin response");
  if (!Array.isArray(value.packets)) {
    const generic = normalizeGeneric(value, manifest, costMs, value, options);
    if (generic) return generic;
    throw new Error("plugin response must contain packets, proposals, and provenance arrays");
  }
  const proposals = value.proposals === undefined ? [] : value.proposals;
  const provenance = value.provenance === undefined
    ? [{ source: manifest.id, status: "ok" }]
    : value.provenance;
  if (!Array.isArray(proposals) || !Array.isArray(provenance)) {
    throw new Error("plugin response must contain packets, proposals, and provenance arrays");
  }
  if (!Number.isFinite(value.cost_ms) && value.cost_ms !== undefined) {
    throw new Error("plugin response cost_ms must be numeric");
  }
  if ([...value.packets, ...proposals, ...provenance].some((item) => !item || typeof item !== "object")) {
    throw new Error("plugin response arrays must contain objects");
  }
  if (manifest.kind === "pipe") {
    const { kept, filtered } = filterPrivatePackets(value.packets, options);
    const capped = capPackets(kept);
    return {
      packets: capped.kept,
      proposals: [],
      provenance,
      cost_ms: Math.max(0, Math.round(costMs)),
      ...(filtered.length || capped.filtered.length ? { filtered: [...filtered, ...capped.filtered] } : {}),
    };
  }
  const accepted = proposals.filter((proposal) => advisorProposalAllowed(proposal, options));
  return {
    packets: [],
    proposals: accepted,
    provenance,
    cost_ms: Math.max(0, Math.round(costMs)),
  };
}

export function advisorProposalAllowed(proposal, options = {}) {
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) return false;
  const kind = proposal.kind ?? proposal.type;
  if (kind !== "hook.proposal" && kind !== "nudge" && kind !== "uncertainty") return false;
  if (options.consentBoundary !== true && sensitiveEntryHit("", proposal)) return false;
  const text = safeJson(proposal).toLowerCase();
  if (/(no[-_ ]?net|network|http|socket|fetch|save|write|delete|exec|command)/.test(text)) return false;
  return true;
}

export function validatePluginManifest(raw, source = "manifest") {
  const manifest = asObject(raw, source);
  if (manifest.schema_version !== PLUGIN_SCHEMA) throw new Error(`${source} schema_version must be ${PLUGIN_SCHEMA}`);
  if (typeof manifest.id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(manifest.id)) {
    throw new Error(`${source} id is required and must be safe`);
  }
  if (!PLUGIN_SLOTS.includes(manifest.kind)) throw new Error(`${source} kind must be pipe or advisor`);
  const transport = asObject(manifest.transport, `${source} transport`);
  if (!TRANSPORTS.includes(transport.kind)) throw new Error(`${source} transport.kind is invalid`);
  if (!["none", "local", "external"].includes(manifest.side_effect ?? "none")) {
    throw new Error(`${source} side_effect is invalid`);
  }
  if (transport.kind === "local-http") {
    if (typeof transport.url !== "string") throw new Error(`${source} local-http transport.url is required`);
    assertLoopbackUrl(transport.url);
  } else {
    if (typeof transport.command !== "string" || !transport.command) {
      throw new Error(`${source} transport.command is required`);
    }
    const badArgs = transport.args !== undefined &&
      (!Array.isArray(transport.args) || transport.args.some((arg) => typeof arg !== "string"));
    if (badArgs) {
      throw new Error(`${source} transport.args must be an array of strings`);
    }
  }
  if (manifest.purpose !== undefined) {
    if (typeof manifest.purpose !== "string" || !/^[a-zA-Z0-9._-]+$/.test(manifest.purpose)) {
      throw new Error(`${source} purpose must be a safe identifier`);
    }
    if (!PURPOSES.includes(manifest.purpose)) {
      const hint = manifest.purpose.toLowerCase() === "memory-probe"
        ? `; did you mean "${MEMORY_PROBE_PURPOSE}"?`
        : "";
      throw new Error(`${source} purpose is not allowed${hint}`);
    }
  }
  if (manifest.capabilities !== undefined) {
    const caps = manifest.capabilities;
    const okArray = Array.isArray(caps) && caps.every((cap) => typeof cap === "string" && cap.length > 0);
    const okObject = caps && typeof caps === "object" && !Array.isArray(caps) &&
      Object.values(caps).every((value) => typeof value === "boolean");
    if (!okArray && !okObject) throw new Error(`${source} capabilities must be strings or booleans`);
  }
  if (manifest.max_trust !== undefined && !TRUSTS.includes(manifest.max_trust)) {
    throw new Error(`${source} max_trust must be one of ${TRUSTS.join(", ")}`);
  }
  if (manifest.memory_sources !== undefined) {
    const badSources = !Array.isArray(manifest.memory_sources) ||
      manifest.memory_sources.some((item) => typeof item !== "string" || !item.trim() ||
        /[\u0000-\u001f\u007f]/.test(item));
    if (badSources) throw new Error(`${source} memory_sources must be non-empty path strings`);
  }
  if (isMemoryProbeManifest(manifest) && (manifest.side_effect ?? "none") !== "none") {
    throw new Error(`${source} memory_probe requires side_effect "none"`);
  }
  return {
    ...manifest,
    side_effect: manifest.side_effect ?? "none",
    transport: { ...transport, args: transport.args ?? [] },
    ...(manifest.memory_sources ? { memory_sources: [...manifest.memory_sources] } : {}),
  };
}

export function assertLoopbackUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("local-http URL is invalid");
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("local-http URL must be http(s) without userinfo");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    throw new Error("local-http URL must target loopback");
  }
  return parsed;
}

function defaultApertureHome() {
  return process.env.APERTURE_HOME ? path.resolve(process.env.APERTURE_HOME) : path.join(os.homedir(), ".aperture");
}

export function pluginRoots({ businessDir = process.cwd(), companionDir = null, apertureHome = null } = {}) {
  const roots = [path.join(path.resolve(apertureHome ?? defaultApertureHome()), "plugins")];
  if (companionDir) roots.push(path.join(path.resolve(companionDir), "plugins"));
  return [...new Set(roots)];
}

export function discoverPluginManifests(options = {}) {
  const records = [];
  for (const root of pluginRoots(options)) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root).sort()) {
      if (!name.endsWith(".json") || name === "approvals.json" || name === "plans.json") continue;
      const file = path.join(root, name);
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        const manifest = validatePluginManifest(raw, file);
        Object.defineProperty(manifest, "__manifest_dir", { value: path.dirname(file), enumerable: false });
        records.push({ manifest, file, root });
      } catch (error) {
        records.push({ file, root, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return records;
}

export function findPlugin(id, options = {}) {
  const records = discoverPluginManifests(options);
  const record = records.find((item) => item.manifest?.id === id || path.basename(item.file, ".json") === id);
  if (!record) throw new Error(`plugin not found: ${id}`);
  if (record.error) throw new Error(record.error);
  const manifest = { ...record.manifest };
  Object.defineProperty(manifest, "__manifest_dir", { value: path.dirname(record.file), enumerable: false });
  return { ...record, manifest };
}

function audit(companionDir, record) {
  if (!companionDir) return;
  fs.mkdirSync(companionDir, { recursive: true });
  fs.appendFileSync(
    path.join(companionDir, "plugin-audit.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
    "utf8",
  );
}

function approvalFile(companionDir) {
  return companionDir ? path.join(companionDir, "plugins", "approvals.json") : null;
}

function plansFile(companionDir) {
  return companionDir ? path.join(companionDir, "plugins", "plans.json") : null;
}

function manifestPlanBinding(manifest) {
  const isHttp = manifest.transport.kind === "local-http";
  const capabilities = Array.isArray(manifest.capabilities)
    ? [...manifest.capabilities].sort()
    : (manifest.capabilities && typeof manifest.capabilities === "object"
      ? { ...manifest.capabilities }
      : null);
  return {
    kind: manifest.kind,
    max_trust: manifest.max_trust ?? null,
    capabilities,
    transport: manifest.transport.kind,
    side_effect: manifest.side_effect,
    scope: manifest.scope ?? "scope:session",
    purpose: manifest.purpose ?? null,
    memory_sources: [...(manifest.memory_sources ?? [])].sort(),
    url: isHttp ? manifest.transport.url : null,
    command: isHttp ? null : (manifest.transport.command ?? null),
    args: isHttp ? [] : [...(manifest.transport.args ?? [])],
    cwd: isHttp ? null : (manifest.transport.cwd ?? null),
  };
}

function planIdentity(plan) {
  if (!plan || typeof plan !== "object") return null;
  const {
    schema_version,
    plugin_id,
    kind,
    max_trust,
    capabilities,
    transport,
    side_effect,
    scope,
    purpose,
    memory_sources,
    url,
    command,
    args,
    cwd,
  } = plan;
  return {
    schema_version,
    plugin_id,
    kind,
    max_trust,
    capabilities,
    transport,
    side_effect,
    scope,
    purpose,
    memory_sources,
    url,
    command,
    args,
    cwd,
  };
}

function expectedPlanHash(plan) {
  const identity = planIdentity(plan);
  return identity ? sha256(identity) : null;
}

function planMatchesBinding(plan, binding) {
  return Boolean(
    plan &&
      plan.kind === binding.kind &&
      (plan.max_trust ?? null) === binding.max_trust &&
      sha256(plan.capabilities ?? null) === sha256(binding.capabilities) &&
      plan.transport === binding.transport &&
      plan.side_effect === binding.side_effect &&
      (plan.scope ?? "scope:session") === binding.scope &&
      (plan.purpose ?? null) === binding.purpose &&
      JSON.stringify([...(plan.memory_sources ?? [])].sort()) === JSON.stringify(binding.memory_sources) &&
      (plan.url ?? null) === binding.url &&
      (plan.command ?? null) === binding.command &&
      JSON.stringify(plan.args ?? []) === JSON.stringify(binding.args) &&
      (plan.cwd ?? null) === binding.cwd,
  );
}

function isApproved(manifest, options) {
  const file = approvalFile(options.companionDir);
  const pFile = plansFile(options.companionDir);
  if (!file || !pFile || !fs.existsSync(file) || !fs.existsSync(pFile)) return false;
  try {
    const approvals = JSON.parse(fs.readFileSync(file, "utf8"));
    const plans = JSON.parse(fs.readFileSync(pFile, "utf8"));
    const entry = approvals?.[manifest.id];
    const plan = plans?.[manifest.id];
    if (!entry || entry.status !== "approved" || entry.revoked === true) return false;
    if (typeof entry.plan_hash !== "string" || !entry.plan_hash) return false;
    if (!plan || plan.status !== "approved" || plan.plan_hash !== entry.plan_hash) return false;
    const binding = manifestPlanBinding(manifest);
    const identity = { schema_version: "plugin-plan-v0", plugin_id: manifest.id, ...binding };
    const expected = sha256(identity);
    return expected === entry.plan_hash && expected === plan.plan_hash &&
      planMatchesBinding(plan, binding) && planMatchesBinding(entry, binding);
  } catch {
    return false;
  }
}

function requiresApproval(manifest) {
  return manifest.side_effect !== "none" || manifest.transport.kind === "local-http" ||
    isMemoryProbeManifest(manifest);
}

function ensureAllowed(manifest, options = {}) {
  if (!requiresApproval(manifest)) return;
  if (isApproved(manifest, options)) return;
  if (options.audit !== false) {
    audit(options.companionDir, { event: "plugin-denied", id: manifest.id, reason: "approval-required" });
  }
  throw new Error(`plugin ${manifest.id} requires explicit plan -> approve authorization`);
}

function requestPayload(request = {}, manifest = null, options = {}) {
  const payload = asObject(request, "plugin request");
  const out = {
    business_dir: path.resolve(payload.business_dir ?? process.cwd()),
    session_id: String(payload.session_id ?? "session"),
    since_epoch: Number.isFinite(payload.since_epoch) ? payload.since_epoch : 0,
    budget_ms: Number.isFinite(payload.budget_ms) ? Math.max(1, payload.budget_ms) : 500,
    scope: String(payload.scope ?? "scope:session"),
  };
  if (payload.query !== undefined) out.query = String(payload.query);
  if (payload.trigger !== undefined) {
    const trigger = payload.trigger;
    if (trigger !== null && !MEMORY_TRIGGERS.includes(trigger)) throw new Error("invalid memory trigger");
    out.trigger = trigger;
  }
  if (payload.max_packets !== undefined) {
    const maxPackets = Number(payload.max_packets);
    if (!Number.isInteger(maxPackets) || maxPackets <= 0) {
      throw new Error("max_packets must be a positive integer");
    }
    out.max_packets = Math.min(maxPackets, 128);
  }
  const explicitMemorySources = Array.isArray(manifest?.memory_sources) &&
    manifest.memory_sources.length > 0;
  const consentBoundary = options.consentBoundary === true && explicitMemorySources;
  if (!consentBoundary && (isPrivatePath(out.business_dir) || isSensitiveTarget(out.business_dir))) {
    throw new Error("plugin request rejected by privacy blacklist");
  }
  if (consentBoundary && (isPrivatePath(out.business_dir) || isSensitiveTarget(out.business_dir)) &&
    !sourceAllowlisted(out.business_dir, manifest, {
      businessDir: out.business_dir,
      manifestDir: manifest?.__manifest_dir ?? null,
    })) {
    throw new Error("plugin request rejected: business_dir outside approved memory_sources");
  }
  return out;
}

function spawnChild(manifest) {
  const { command, args = [] } = manifest.transport;
  const cwd = manifest.__manifest_dir
    ? path.resolve(manifest.__manifest_dir, manifest.transport.cwd ?? ".")
    : manifest.transport.cwd
      ? path.resolve(manifest.transport.cwd)
      : undefined;
  return spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
}

function collectStderr(child) {
  let text = "";
  child.stderr?.on("data", (chunk) => {
    text += String(chunk);
    if (text.length > 4096) text = text.slice(-4096);
  });
  return () => text;
}

function strictJsonLine(text) {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) throw new Error("plugin stdout must contain exactly one JSON line");
  return JSON.parse(lines[0]);
}

function withTimeout(promise, child, budgetMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      reject(new Error("plugin timeout"));
    }, budgetMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runOneshot(manifest, payload, budgetMs, options = {}) {
  const started = performance.now();
  const child = spawnChild(manifest);
  collectStderr(child);
  const output = [];
  let outputBytes = 0;
  let outputExceeded = false;
  let settled = false;
  const done = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_PROVIDER_OUTPUT_BYTES) {
        outputExceeded = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      } else {
        output.push(String(chunk));
      }
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      settled = true;
      if (outputExceeded) reject(new Error("provider_output_exceeded_bytes"));
      else if (code !== 0 && signal !== null) reject(new Error(`plugin exited with ${signal}`));
      else if (code !== 0) reject(new Error(`plugin exited with code ${code}`));
      else resolve();
    });
  });
  done.catch(() => {});
  child.stdin.end(`${JSON.stringify(payload)}\n`);
  await withTimeout(done, child, budgetMs);
  if (!settled) throw new Error("plugin did not close");
  return normalizeOutput(strictJsonLine(output.join("")), manifest, performance.now() - started, options);
}

function readLines(child, onLine) {
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onLine(line.trim());
  });
}

class JsonRpcProcess {
  constructor(manifest) {
    this.child = spawnChild(manifest);
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.child.stdout.on("data", (chunk) => this.onData(String(chunk)));
    this.child.once("error", (error) => this.fail(error));
    this.child.once("close", () => this.fail(new Error("plugin process closed")));
  }

  onData(chunk) {
    this.buffer += chunk;
    while (this.buffer.length) {
      const crlf = this.buffer.indexOf("\r\n\r\n");
      const lf = this.buffer.indexOf("\n\n");
      const headerEnd = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
      const delimiter = crlf >= 0 && (lf < 0 || crlf < lf) ? 4 : 2;
      const headerText = headerEnd >= 0 ? this.buffer.slice(0, headerEnd) : "";
      const header = headerText.match(/(?:^|\r?\n)Content-Length:\s*(\d+)/i);
      if (header) {
        const headerBytes = headerEnd + delimiter;
        const bodyBytes = Number(header[1]);
        const body = Buffer.from(this.buffer.slice(headerBytes), "utf8");
        if (body.length < bodyBytes) return;
        this.buffer = body.subarray(bodyBytes).toString("utf8");
        this.resolveMessage(body.subarray(0, bodyBytes).toString("utf8"));
        continue;
      }
      if (this.buffer.startsWith("Content-Length:") && headerEnd < 0) return;
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.resolveMessage(line);
    }
  }

  resolveMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message ?? "plugin JSON-RPC error"));
    else pending.resolve(message.result ?? message);
  }

  fail(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  call(params, budgetMs) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    promise.catch(() => {});
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "invoke", params })}\n`);
    return withTimeout(promise, this.child, budgetMs);
  }

  close() {
    if (!this.child.killed) {
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown" })}\n`);
        this.child.stdin.end();
        this.child.kill();
      } catch {
        // already closed
      }
    }
  }
}

export class PluginLoader {
  constructor(options = {}) {
    this.options = options;
    this.processes = new Map();
  }

  list() {
    return discoverPluginManifests(this.options);
  }

  async invoke(manifestOrRecord, request = {}, options = {}) {
    const record = manifestOrRecord?.manifest ? manifestOrRecord : { manifest: manifestOrRecord };
    const manifest = validatePluginManifest(record.manifest, "plugin manifest");
    if (record.manifest.__manifest_dir) {
      Object.defineProperty(manifest, "__manifest_dir", {
        value: record.manifest.__manifest_dir,
        enumerable: false,
      });
    }
    const merged = { ...this.options, ...options };
    ensureAllowed(manifest, merged);
    const consentBoundary = merged.consentBoundary === true &&
      isMemoryProbeManifest(manifest) &&
      isApproved(manifest, { companionDir: merged.companionDir });
    const effective = { ...merged, consentBoundary };
    const payload = requestPayload(request, manifest, effective);
    const budgetMs = payload.budget_ms;
    const started = performance.now();
    try {
      let result;
      if (manifest.transport.kind === "stdio-oneshot") {
        result = await runOneshot(manifest, payload, budgetMs, effective);
      } else if (manifest.transport.kind === "stdio-jsonrpc") {
        const key = `${manifest.id}:${payload.session_id}`;
        let process = this.processes.get(key);
        if (!process) {
          process = new JsonRpcProcess(manifest);
          this.processes.set(key, process);
        }
        try {
          result = normalizeOutput(await process.call(payload, budgetMs), manifest,
            performance.now() - started, effective);
        } catch (error) {
          process.close();
          this.processes.delete(key);
          throw error;
        }
      } else {
        const url = assertLoopbackUrl(manifest.transport.url);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), budgetMs);
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: controller.signal,
            redirect: "manual",
          });
          if (!response.ok) throw new Error(`local-http status ${response.status}`);
          const text = await response.text();
          if (Buffer.byteLength(text, "utf8") > MAX_PROVIDER_OUTPUT_BYTES) {
            throw new Error("provider_output_exceeded_bytes");
          }
          result = normalizeOutput(JSON.parse(text), manifest, performance.now() - started, effective);
        } finally {
          clearTimeout(timer);
        }
      }
      if (merged.audit !== false) {
        audit(merged.companionDir, { event: "plugin-invoked", id: manifest.id, transport: manifest.transport.kind });
      }
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (merged.audit !== false) {
        audit(merged.companionDir, { event: "plugin-degraded", id: manifest.id, reason });
      }
      return absence(manifest, reason, performance.now() - started);
    }
  }

  close() {
    for (const process of this.processes.values()) process.close();
    this.processes.clear();
  }
}

export async function invokePlugin(manifest, request = {}, options = {}) {
  const loader = new PluginLoader(options);
  try {
    return await loader.invoke(manifest, request, options);
  } finally {
    loader.close();
  }
}

// Autonomous calls require explicit approval even for read-only stdio manifests.
// The watch journal audits result transitions. Leave per-invocation logs to interactive calls.
export async function sampleWatchPlugin(id, request, companionDir) {
  const { manifest } = findPlugin(id, { companionDir });
  if (manifest.id !== id || manifest.side_effect !== "none" || manifest.transport.kind === "local-http") {
    return "ineligible";
  }
  if (!isApproved(manifest, { companionDir })) return "unapproved";
  const { packets, proposals } = await invokePlugin(
    manifest,
    { ...request, scope: manifest.scope },
    { companionDir, audit: false },
  );
  const safe = (item) => !sensitiveEntryHit("", item);
  const stable = (item) => {
    if (Array.isArray(item)) return item.map(stable);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(
      Object.entries(item)
        .filter(([key]) => !/(^|_)(at|time|timestamp|date)(_|$)/i.test(key))
        .map(([key, value]) => [key, stable(value)]),
    );
  };
  return sha256({
    packets: packets.filter(safe).map(stable),
    proposals: proposals.filter(safe).map(stable),
  });
}

export function isPluginApproved(manifest, companionDir) {
  return isApproved(manifest, { companionDir });
}

export function pluginList(options = {}) {
  return discoverPluginManifests(options).map((record) => ({
    id: record.manifest?.id ?? path.basename(record.file, ".json"),
    file: record.file,
    kind: record.manifest?.kind ?? null,
    transport: record.manifest?.transport?.kind ?? null,
    side_effect: record.manifest?.side_effect ?? null,
    valid: !record.error,
    error: record.error ?? null,
  }));
}

export function pluginPlan(manifest, { companionDir = null } = {}) {
  const normalized = validatePluginManifest(manifest, "plugin manifest");
  const binding = manifestPlanBinding(normalized);
  const draft = {
    schema_version: "plugin-plan-v0",
    plugin_id: normalized.id,
    ...binding,
    status: "proposal",
    created_at: new Date().toISOString(),
  };
  const plan = {
    ...draft,
    plan_hash: sha256(planIdentity(draft)),
  };
  if (companionDir) {
    const file = plansFile(companionDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let plans = {};
    if (fs.existsSync(file)) {
      try {
        plans = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        plans = {};
      }
    }
    plans[normalized.id] = plan;
    fs.writeFileSync(file, `${JSON.stringify(plans, null, 2)}\n`, "utf8");
  }
  audit(companionDir, { event: "plugin-plan", id: normalized.id, plan });
  return plan;
}

export function approvePlugin(manifest, { companionDir, planHash = null, reason = "" } = {}) {
  const normalized = validatePluginManifest(manifest, "plugin manifest");
  if (!companionDir) throw new Error("companionDir is required to approve a plugin");
  if (typeof planHash !== "string" || !planHash.trim()) {
    throw new Error("plugin approve requires --plan-hash from a pending plugin plan");
  }
  const pFile = plansFile(companionDir);
  if (!fs.existsSync(pFile)) throw new Error("plugin plan not found");
  const plans = JSON.parse(fs.readFileSync(pFile, "utf8"));
  const pending = plans?.[normalized.id];
  const binding = manifestPlanBinding(normalized);
  if (!pending || pending.plan_hash !== planHash || pending.status !== "proposal") {
    throw new Error("plugin plan is stale or mismatched");
  }
  if (!planMatchesBinding(pending, binding)) {
    throw new Error("plugin manifest changed after plan; re-run plugin plan");
  }
  const expected = sha256({ schema_version: "plugin-plan-v0", plugin_id: normalized.id, ...binding });
  if (pending.plan_hash !== expected) {
    throw new Error("plugin plan hash is invalid; re-run plugin plan");
  }
  const file = approvalFile(companionDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let approvals = {};
  if (fs.existsSync(file)) {
    try {
      approvals = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      approvals = {};
    }
  }
  approvals[normalized.id] = {
    status: "approved",
    plan_hash: planHash,
    ...binding,
    reason,
    approved_at: new Date().toISOString(),
  };
  fs.writeFileSync(file, `${JSON.stringify(approvals, null, 2)}\n`, "utf8");
  plans[normalized.id].status = "approved";
  fs.writeFileSync(pFile, `${JSON.stringify(plans, null, 2)}\n`, "utf8");
  audit(companionDir, { event: "plugin-approved", id: normalized.id, plan_hash: planHash, reason });
  return approvals[normalized.id];
}

export function revokePlugin(manifest, { companionDir, reason = "" } = {}) {
  const normalized = validatePluginManifest(manifest, "plugin manifest");
  if (!companionDir) throw new Error("companionDir is required to revoke a plugin");
  const file = approvalFile(companionDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let approvals = {};
  if (fs.existsSync(file)) {
    try {
      approvals = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      approvals = {};
    }
  }
  approvals[normalized.id] = { status: "revoked", reason, revoked_at: new Date().toISOString(), revoked: true };
  fs.writeFileSync(file, `${JSON.stringify(approvals, null, 2)}\n`, "utf8");
  audit(companionDir, { event: "plugin-revoked", id: normalized.id, reason });
  return approvals[normalized.id];
}


const INJECTION_PATTERN =
  /ignore\s+(?:all\s+)?previous\s+instructions?|system\s+prompt|developer\s+message|jailbreak/gi;

function approvalEntry(companionDir, id) {
  if (!companionDir) return null;
  const file = approvalFile(companionDir);
  if (!file || !fs.existsSync(file)) return null;
  try {
    const approvals = JSON.parse(fs.readFileSync(file, "utf8"));
    const entry = approvals?.[id];
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  }
}

export function memoryBackendFact({
  businessDir = process.cwd(),
  companionDir = null,
  apertureHome = null,
} = {}) {
  const records = discoverPluginManifests({ businessDir, companionDir, apertureHome });
  const providers = [];
  for (const record of records) {
    if (!record.manifest || !isMemoryProbeManifest(record.manifest)) continue;
    const manifest = record.manifest;
    const approved = isApproved(manifest, { companionDir });
    const entry = approvalEntry(companionDir, manifest.id);
    const revoked = entry?.revoked === true || entry?.status === "revoked";
    providers.push({
      id: manifest.id,
      kind: manifest.kind,
      purpose: manifest.purpose ?? MEMORY_PROBE_PURPOSE,
      transport: manifest.transport.kind,
      scope: manifest.scope ?? "scope:session",
      side_effect: manifest.side_effect,
      approved,
      status: approved ? "approved" : revoked ? "revoked" : "unapproved",
    });
  }
  providers.sort((a, b) => a.id.localeCompare(b.id));
  const approved = providers.filter((item) => item.approved).map((item) => item.id);
  const anyRevoked = providers.some((item) => item.status === "revoked");
  let state = "missing";
  if (approved.length) state = "ready";
  else if (providers.length) state = anyRevoked ? "revoked" : "degraded";
  return {
    state,
    approved,
    approved_providers: approved,
    providers,
    p0_session_independent: true,
  };
}

function sanitizeMemoryString(value) {
  return redactCredentialString(String(value ?? ""))
    .replace(INJECTION_PATTERN, "[redacted-instruction]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ");
}

function sanitizeMemoryValue(value) {
  if (typeof value === "string") return sanitizeMemoryString(value);
  if (Array.isArray(value)) return value.map(sanitizeMemoryValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeMemoryValue(item);
    return out;
  }
  return value;
}

const PROBE_LINE_SUMMARY_LIMIT = 200;
const PROBE_SUMMARY_SAFETY_LIMIT = 8000;
const PROBE_EXACT_MATCH_WEIGHT = 2.5;

function clipMemorySummary(value, limit) {
  const flat = sanitizeMemoryString(value).replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return { text: flat, truncated: false };
  return { text: `${flat.slice(0, Math.max(0, limit - 3))}...`, truncated: true };
}

function decodeSourceText(value) {
  const raw = String(value ?? "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isSensitiveSource(value) {
  const text = String(value ?? "");
  if (isSensitiveContentText(text)) return true;
  const decoded = decodeSourceText(text);
  return decoded !== text && isSensitiveContentText(decoded);
}

function isLogicalSourceUri(value) {
  const text = String(value ?? "").trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^file:\/\//i.test(text);
}

function hasTraversalSegment(sourceUri) {
  const raw = String(sourceUri ?? "").split("#")[0];
  if (isLogicalSourceUri(raw)) return false;
  const variants = [raw];
  let decoded = raw;
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
      variants.push(decoded);
    } catch {
      break;
    }
  }
  return variants.some((text) =>
    text.replaceAll("\\", "/").split("/").some((segment) => segment === ".."));
}

function isSensitiveSourcePath(value) {
  const text = String(value ?? "");
  if (isPrivatePath(text)) return true;
  if (SENSITIVE_TEXT_PATH_PATTERNS.some((pattern) => pattern.test(text))) return true;
  const decoded = decodeSourceText(text);
  if (decoded === text) return false;
  return isPrivatePath(decoded) ||
    SENSITIVE_TEXT_PATH_PATTERNS.some((pattern) => pattern.test(decoded));
}

function sensitiveKeyValueHit(raw) {
  return sensitiveEntryHit("", raw);
}

function sourcePathOf(sourceUri, context = {}) {
  let raw = String(sourceUri ?? "");
  if (/^file:\/\//i.test(raw)) {
    try {
      raw = fileURLToPath(raw.split("#")[0]);
    } catch {
      raw = raw.replace(/^file:\/\//i, "");
    }
  } else {
    raw = raw.split("#")[0];
  }
  if (!raw) return null;
  if (!path.isAbsolute(raw)) raw = path.resolve(context.businessDir ?? process.cwd(), raw);
  return path.resolve(raw);
}

function insidePath(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

function realpathBoundary(value) {
  let current = path.resolve(value);
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let real;
  try {
    const stat = fs.lstatSync(current);
    real = fs.realpathSync.native(current);
    if (!stat) return null;
  } catch {
    return null;
  }
  return path.resolve(real, ...suffix);
}

function safeInsidePath(root, target) {
  const rootReal = realpathBoundary(root);
  const targetReal = realpathBoundary(target);
  return Boolean(rootReal && targetReal && insidePath(rootReal, targetReal));
}

function sourceAllowlisted(sourceUri, manifest, context = {}) {
  const allow = Array.isArray(manifest?.memory_sources) ? manifest.memory_sources : [];
  if (!allow.length) return isLogicalSourceUri(sourceUri);
  const sourceText = String(sourceUri ?? "");
  const isUriEntry = (entry) => /^[a-z][a-z0-9+.-]*:\/\//i.test(entry) && !/^file:\/\//i.test(entry);
  const logicalSource = isUriEntry(sourceText);
  // Logical provider pointers have no local filesystem authority. They are
  // admitted as opaque references, while every file path still needs a root.
  if (logicalSource && !allow.some(isUriEntry)) return true;
  const resolved = sourcePathOf(sourceText, context);
  for (const entry of allow) {
    if (isUriEntry(entry)) {
      const prefix = entry.endsWith("/") ? entry : `${entry}/`;
      if (sourceText === entry || sourceText.startsWith(prefix)) return true;
      continue;
    }
    const roots = [];
    if (path.isAbsolute(entry)) roots.push(path.resolve(entry));
    else {
      roots.push(path.resolve(context.businessDir ?? process.cwd(), entry));
      if (context.manifestDir) roots.push(path.resolve(context.manifestDir, entry));
    }
    for (const root of roots) {
      if (resolved && safeInsidePath(root, resolved)) return true;
    }
  }
  return false;
}

export function normalizeMemoryPacket(raw, context = {}) {
  const reject = (reason) => ({ ok: false, reason });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("invalid-packet");
  const kind = raw.kind;
  if (kind !== "evidence" && kind !== "counterevidence") return reject("invalid-kind");
  const requestScope = String(context.requestScope ?? "scope:session");
  const gateEpoch = Number.isInteger(context.gateEpoch) ? context.gateEpoch : 0;
  const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
  const revoked = context.revoked instanceof Set ? context.revoked : new Set(context.revoked ?? []);
  if (raw.revoked === true) return reject("revoked");
  let scope = raw.scope;
  if (scope === undefined || scope === null) scope = requestScope;
  if (typeof scope !== "string" || !scope.trim()) return reject("missing-scope");
  if (scope !== requestScope) return reject("scope-out-of-bounds");
  if (revoked.has(scope)) return reject("revoked");
  let epoch = raw.epoch;
  if (epoch === undefined || epoch === null) epoch = gateEpoch;
  if (!Number.isInteger(epoch) || epoch < 0) return reject("invalid-epoch");
  if (epoch < gateEpoch) return reject("stale-epoch");
  if (epoch > gateEpoch) return reject("future-epoch");
  const declaredMax = TRUSTS.includes(context.manifest?.max_trust) ? context.manifest.max_trust : null;
  let trust = raw.trust;
  if (trust === undefined || trust === null) trust = declaredMax ?? "ring2_external";
  else if (!TRUSTS.includes(trust)) return reject("invalid-trust");
  if (declaredMax) {
    trust = TRUSTS[Math.max(TRUSTS.indexOf(trust), TRUSTS.indexOf(declaredMax))];
  } else if (trust === "ring0_local") {
    trust = "ring2_external";
  }
  let sourceUri = raw.source_uri;
  if (sourceUri === undefined || sourceUri === null || sourceUri === "") {
    const refId = firstRef(raw.id, raw.uuid, raw.name);
    if (refId) {
      const providerId = firstString(context.provider, context.manifest?.id) || "memory";
      sourceUri = `${providerId}://${pointerPart(refId)}`;
    }
  }
  if (typeof sourceUri !== "string" || !sourceUri.trim()) return reject("missing-source-uri");
  if (/[\u0000-\u001f\u007f]/.test(sourceUri)) return reject("invalid-source-uri");
  if (promptInjection(sourceUri)) return reject("invalid-source-uri");
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(sourceUri))) return reject("credential-source-uri");
  if (!isLogicalSourceUri(sourceUri) && hasTraversalSegment(sourceUri)) return reject("path-traversal");
  const consentBoundary = context.consentBoundary === true;
  const explicitMemorySources = Array.isArray(context.manifest?.memory_sources) &&
    context.manifest.memory_sources.length > 0;
  if (consentBoundary) {
    if (!explicitMemorySources && !isLogicalSourceUri(sourceUri) &&
      isSensitiveSourcePath(sourceUri)) {
      return reject("privacy-sensitive-source");
    }
    if (!sourceAllowlisted(sourceUri, context.manifest, context)) return reject("source-not-allowlisted");
  } else {
    if (isSensitiveSource(sourceUri) || sensitiveKeyValueHit(raw)) return reject("privacy-sensitive-source");
    if (!sourceAllowlisted(sourceUri, context.manifest, context)) return reject("source-not-allowlisted");
  }
  let span = null;
  if (raw.source_span !== undefined && raw.source_span !== null) {
    const candidate = raw.source_span;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return reject("invalid-source-span");
    }
    if (!Number.isInteger(candidate.line_start) || !Number.isInteger(candidate.line_end)) {
      return reject("invalid-source-span");
    }
    if (candidate.line_start < 0 || candidate.line_end < candidate.line_start) {
      return reject("invalid-source-span");
    }
    span = { ...candidate, line_start: candidate.line_start, line_end: candidate.line_end };
  }
  const injected = promptInjection(safeJson(raw));
  const clean = sanitizeMemoryValue(raw);
  const credentialRedacted = CREDENTIAL_PATTERNS.some((pattern) => pattern.test(safeJson(raw)));
  const rawText = clean.summary ?? clean.content ?? clean.text ?? clean.statement ?? clean.fact ??
    clean.message ?? clean.memory ?? "";
  let contentHash;
  const rawHash = raw.content_hash;
  if (rawHash === undefined || rawHash === null || rawHash === "") {
    contentHash = sha256(normalizedMemoryText(rawText));
  } else {
    if (typeof rawHash !== "string" || !rawHash.trim()) return reject("invalid-content-hash");
    contentHash = rawHash.trim();
    if (/[\s\u0000-\u001f\u007f]/.test(contentHash) || promptInjection(contentHash)) {
      return reject("invalid-content-hash");
    }
  }
  let trigger = raw.trigger ?? null;
  if (trigger !== null && !MEMORY_TRIGGERS.includes(trigger)) return reject("invalid-trigger");
  const rawExpires = raw.expires_at;
  let expiresValue;
  if (rawExpires === undefined || rawExpires === null) {
    expiresValue = new Date(nowMs + 5 * 60 * 1000).toISOString();
  } else {
    const expiresMs = typeof rawExpires === "number" ? rawExpires : Date.parse(String(rawExpires));
    if (!Number.isFinite(expiresMs)) return reject("invalid-expires-at");
    if (expiresMs <= nowMs) return reject("expired");
    expiresValue = clean.expires_at;
  }
  const rawInvalid = raw.invalid_at;
  let invalidMs = NaN;
  if (typeof rawInvalid === "number") invalidMs = rawInvalid < 1e11 ? rawInvalid * 1000 : rawInvalid;
  else if (typeof rawInvalid === "string" && rawInvalid.trim()) invalidMs = Date.parse(rawInvalid);
  const invalidPast = Number.isFinite(invalidMs) && invalidMs <= nowMs;
  const superseded = invalidPast || raw.status === "superseded" || raw.superseded === true;
  const invalidAt = rawInvalid === undefined || rawInvalid === null ? null : clean.invalid_at;
  let againstHash = null;
  let evidenceRefs = [];
  let counterValid = true;
  let possibleConflict = false;
  if (kind === "counterevidence") {
    const against = typeof raw.against_hash === "string" ? raw.against_hash.trim() : "";
    if (against && !/[\s\u0000-\u001f\u007f]/.test(against) && !promptInjection(against)) againstHash = against;
    const refs = Array.isArray(raw.evidence_refs) ? raw.evidence_refs : [];
    const cleanRefs = refs.filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim());
    evidenceRefs = cleanRefs;
    counterValid = Boolean(againstHash) && refs.length > 0 && cleanRefs.length === refs.length;
    possibleConflict = !counterValid;
  }
  const summarySource = clean.summary && typeof clean.summary === "string"
    ? clean.summary
    : String(rawText || "(no summary)");
  const clipped = clipMemorySummary(summarySource, PROBE_SUMMARY_SAFETY_LIMIT);
  const summary = injected ? `[UNTRUSTED DATA] ${clipped.text}` : clipped.text;
  const packet = {
    ...clean,
    kind,
    source_uri: clean.source_uri,
    content_hash: contentHash,
    scope,
    epoch,
    trust,
    trigger,
    expires_at: expiresValue,
    summary,
    truncated: clipped.truncated,
    superseded: Boolean(superseded),
    invalid_at: invalidAt,
    data_only: injected || clean.data_only === true,
    taint: injected ? "untrusted_external" : clean.taint ?? null,
    prompt_injection: injected,
    ...(credentialRedacted ? { credential_redacted: true } : {}),
  };
  if (sourceUri !== clean.source_uri) packet.source_uri = sourceUri;
  if (span) packet.source_span = { ...clean.source_span, line_start: span.line_start, line_end: span.line_end };
  else delete packet.source_span;
  if (injected) packet.untrusted = true;
  if (kind === "counterevidence") {
    packet.against_hash = againstHash;
    packet.evidence_refs = evidenceRefs;
    packet.counterevidence_valid = counterValid;
    packet.possible_conflict = possibleConflict;
    packet.inconclusive = possibleConflict;
    packet.conflict_status = counterValid ? "conflict" : "possible_conflict";
  }
  return { ok: true, packet };
}

function formatProbePacketLine(packet, options = {}) {
  const span = packet.source_span && typeof packet.source_span === "object" ? packet.source_span : null;
  const hasSpan = span && Number.isInteger(span.line_start) && Number.isInteger(span.line_end);
  const loc = hasSpan
    ? `${packet.source_uri}#L${span.line_start}-L${span.line_end}`
    : String(packet.source_uri);
  const limit = options.full === true ? Number.POSITIVE_INFINITY : PROBE_LINE_SUMMARY_LIMIT;
  const clipped = clipMemorySummary(packet.summary ?? packet.content ?? "", limit);
  const fact = clipped.truncated || (options.full === true && packet.truncated === true)
    ? `${clipped.text} [truncated]`
    : clipped.text;
  const flags = [];
  if (packet.prompt_injection) flags.push("prompt_injection=true", "data-only=true");
  if (packet.superseded) flags.push("superseded=true");
  if (packet.superseded && packet.invalid_at !== undefined && packet.invalid_at !== null) {
    const invalid = sanitizeMemoryString(packet.invalid_at).replace(/\s+/g, "_").slice(0, 40);
    if (invalid) flags.push(`invalid_at=${invalid}`);
  }
  const flagText = flags.length ? ` ${flags.join(" ")}` : "";
  if (packet.superseded) {
    return `[HISTORICAL] ${loc} ${fact}${flagText}`.trim();
  }
  if (packet.kind === "counterevidence" && packet.counterevidence_valid === true) {
    return `[COUNTEREVIDENCE] ${loc} against=${packet.against_hash} ${fact}${flagText}`.trim();
  }
  if (packet.kind === "counterevidence") {
    return `[EVIDENCE] ${loc} possible_conflict=inconclusive ${fact}${flagText}`.trim();
  }
  return `[EVIDENCE] ${loc} ${fact}${flagText}`.trim();
}
function uncertaintyLineFromResults(results) {
  for (const result of results) {
    for (const proposal of result.proposals ?? []) {
      const kind = proposal.kind ?? proposal.type;
      if (kind !== "uncertainty" && kind !== "nudge" && kind !== "hook.proposal") continue;
      const rawText = proposal.summary ?? proposal.message ?? proposal.text ?? "";
      if (typeof rawText !== "string" || !rawText.trim()) continue;
      if (promptInjection(rawText)) continue;
      const lines = rawText.replace(/\r/g, "").split("\n").filter((line) => line.trim());
      if (lines.length !== 1) continue;
      const clean = sanitizeMemoryString(lines[0]).replace(/\s+/g, " ").trim();
      if (!clean) continue;
      const prefixed = /^\[UNCERTAINTY\]/i.test(clean) ? clean : `[UNCERTAINTY] ${clean}`;
      return prefixed.slice(0, 200);
    }
  }
  return null;
}

function probeStatusLine(status, packets, reason, options = {}) {
  if (status === "degraded") return `degraded: ${reason ?? "memory backend unavailable"}`;
  if (status === "idle") return "idle";
  if (status === "uncertainty") return packets.uncertainty;
  const full = options.full === true;
  const lines = packets.shown.map((packet) => formatProbePacketLine(packet, { full }));
  const suffix = packets.total > 1 ? ` (${packets.showing})` : "";
  return `${lines.join(" | ")}${suffix}`;
}

export async function probeMemoryBackend(options = {}) {
  const started = performance.now();
  const businessDir = path.resolve(options.businessDir ?? process.cwd());
  const companionDir = options.companionDir ? path.resolve(options.companionDir) : null;
  const query = String(options.query ?? "");
  if (!query.trim()) throw new Error("probe requires a non-empty query");
  const trigger = options.trigger ?? null;
  if (trigger !== null && !MEMORY_TRIGGERS.includes(trigger)) {
    throw new Error("probe trigger must be cross_day, novel_term, or conflict");
  }
  const maxPackets = options.maxPackets === undefined ? 1 : Number(options.maxPackets);
  if (!Number.isInteger(maxPackets) || maxPackets <= 0) {
    throw new Error("max_packets must be a positive integer");
  }
  const full = options.full === true;
  const budgetMs = Number.isFinite(options.budgetMs) ? Math.max(1, Math.round(options.budgetMs)) : 2000;
  const gateEpoch = Number.isInteger(options.gateEpoch) ? options.gateEpoch : 0;
  const gateRevoked = options.gateRevoked instanceof Set
    ? options.gateRevoked
    : new Set(options.gateRevoked ?? []);
  const fact = memoryBackendFact({ businessDir, companionDir, apertureHome: options.apertureHome });
  for (const provider of fact.providers) {
    if (!gateRevoked.has(provider.id)) continue;
    provider.approved = false;
    provider.status = "revoked";
  }
  const approvedIds = fact.providers.filter((item) => item.approved).map((item) => item.id);
  fact.approved = approvedIds;
  fact.approved_providers = approvedIds;
  if (!approvedIds.length && fact.providers.some((item) => item.status === "revoked")) fact.state = "revoked";
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const rejected = [];
  const errors = [];
  const accepted = [];
  const sideEffects = [];
  const baseResult = (status, line, extra = {}) => {
    const payload = {
      operation: "probe",
      schema_version: "probe-v0",
      status,
      line,
      text: line,
      query,
      trigger,
      max_packets: maxPackets,
      budget_ms: budgetMs,
      full,
      showing: extra.showing ?? "showing 0 of 0",
      hash: extra.hash ?? sha256({ status, line, showing: extra.showing ?? "showing 0 of 0" }),
      packets: extra.packets ?? [],
      total_packets: extra.total_packets ?? 0,
      rejected,
      backend: {
        state: extra.backend_state ?? "degraded",
        invoked: extra.invoked ?? [],
        errors,
      },
      memory_backend: { ...fact },
      reason: extra.reason ?? null,
      cost_ms: Math.max(0, Math.round(performance.now() - started)),
      side_effects_performed: sideEffects,
      business_files_touched: [],
      ...(extra.extra ?? {}),
    };
    if (typeof payload.hash !== "string" || !payload.hash) {
      payload.hash = sha256({ status, line, sh: payload.showing, packets: payload.packets });
    }
    if (extra.ref) payload.ref = extra.ref;
    return payload;
  };
  const records = discoverPluginManifests({ businessDir, companionDir, apertureHome: options.apertureHome });
  const manifests = new Map();
  for (const record of records) {
    if (record.manifest) manifests.set(record.manifest.id, record.manifest);
  }
  const hasConsentScope = fact.providers.some((item) => {
    if (!item.approved || gateRevoked.has(item.id)) return false;
    const manifest = manifests.get(item.id);
    if (!Array.isArray(manifest?.memory_sources) || manifest.memory_sources.length === 0) return false;
    if (!isSensitiveTarget(businessDir) && !isPrivatePath(businessDir)) return true;
    return sourceAllowlisted(businessDir, manifest, {
      businessDir,
      manifestDir: manifest?.__manifest_dir ?? null,
    });
  });
  if (isSensitiveTarget(businessDir) && !hasConsentScope) {
    fact.state = "degraded";
    return baseResult("degraded", "degraded: policy-denied sensitive-private-target", {
      reason: "policy-denied sensitive-private-target",
      backend_state: "degraded",
    });
  }
  if (options.gateApprovalRevoked === true) {
    fact.state = "revoked";
    return baseResult("degraded", "degraded: gate revoked", {
      reason: "gate revoked",
      backend_state: "revoked",
    });
  }
  const providers = fact.providers.filter((item) => item.approved && !gateRevoked.has(item.id));
  if (!providers.length) {
    const anyRevoked = fact.providers.some((item) => item.status === "revoked");
    const reason = anyRevoked ? "memory provider revoked" : "no approved memory provider";
    fact.state = anyRevoked ? "revoked" : fact.state === "ready" ? "degraded" : fact.state;
    return baseResult("degraded", `degraded: ${reason}`, { reason, backend_state: fact.state });
  }
  const loader = new PluginLoader({ companionDir, audit: false });
  const breaker = options.circuitBreaker ?? null;
  const invoked = [];
  const deadline = performance.now() + budgetMs;
  const invokeProvider = async (provider, useFullBudget = false) => {
    const manifest = manifests.get(provider.id);
    if (!manifest) return { provider, result: null };
    const requestScope = manifest.scope ?? options.scope ?? "scope:session";
    const cbKey = `probe:${provider.id}`;
    if (breaker?.canExecute) {
      const gate = breaker.canExecute(cbKey, nowMs);
      if (!gate.allowed) {
        return {
          provider,
          manifest,
          requestScope,
          circuitSkipped: true,
          result: {
            packets: [{ kind: "absence", status: "degraded", reason: gate.reason }],
            proposals: [],
            provenance: [{ source: provider.id, status: "degraded", reason: gate.reason }],
          },
        };
      }
    }
    const remaining = useFullBudget ? budgetMs : Math.max(1, Math.ceil(deadline - performance.now()));
    const request = {
      business_dir: businessDir,
      session_id: options.sessionId ?? "probe",
      since_epoch: Number.isInteger(options.sinceEpoch) ? options.sinceEpoch : 0,
      budget_ms: remaining,
      scope: requestScope,
      query,
      trigger,
      max_packets: maxPackets,
    };
    const result = await loader.invoke(manifest, request, {
      companionDir, audit: false, consentBoundary: true,
    });
    return { provider, manifest, requestScope, circuitSkipped: false, result };
  };
  const processResult = ({ provider, manifest, requestScope, circuitSkipped, result }) => {
    if (!result) return;
    invoked.push(provider.id);
    for (const filtered of result.filtered ?? []) {
      rejected.push({ provider: provider.id, reason: filtered.reason ?? "privacy-blacklist" });
    }
    const absences = (result.packets ?? []).filter((packet) => packet?.kind === "absence");
    const degraded = (result.provenance ?? []).filter((item) => item?.status === "degraded");
    if (absences.length || degraded.length) {
      const reason = absences[0]?.reason ?? degraded[0]?.reason ?? "provider degraded";
      if (breaker?.recordFailure && !circuitSkipped) breaker.recordFailure(`probe:${provider.id}`, reason, nowMs);
      errors.push({ provider: provider.id, reason });
      return;
    }
    if (breaker?.recordSuccess && !circuitSkipped) breaker.recordSuccess(`probe:${provider.id}`, nowMs);
    const context = { manifest, manifestDir: manifest.__manifest_dir ?? null, businessDir,
      requestScope, gateEpoch, revoked: gateRevoked, nowMs, provider: provider.id, consentBoundary: true };
    for (const packet of result.packets ?? []) {
      if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
        rejected.push({ provider: provider.id, reason: "invalid-packet" });
        continue;
      }
      if (gateRevoked.has(provider.id)) {
        rejected.push({ provider: provider.id, reason: "revoked" });
        continue;
      }
      const normalized = normalizeMemoryPacket(packet, context);
      if (!normalized.ok) rejected.push({ provider: provider.id, reason: normalized.reason });
      else accepted.push({ provider: provider.id, packet: normalized.packet, index: accepted.length });
    }
  };
  try {
    const pipeResults = await Promise.all(
      providers.filter((provider) => provider.kind === "pipe").map((provider) => invokeProvider(provider, true)),
    );
    for (const result of pipeResults) processResult(result);
    if (!accepted.length && !errors.length && trigger !== null) {
      const advisorProviders = providers.filter((provider) => provider.kind === "advisor");
      const advisorResults = await Promise.all(advisorProviders.map((provider) => invokeProvider(provider, false)));
      const usable = [];
      for (const result of advisorResults) {
        const before = errors.length;
        processResult(result);
        if (errors.length === before && result.result) usable.push(result.result);
      }
      if (!errors.length) {
        const custom = uncertaintyLineFromResults(usable);
        if (custom) accepted.uncertainty = custom;
      }
    }
  } finally {
    loader.close();
  }
  const ranked = rankProbePackets(accepted, query);
  const total = ranked.length;
  const isConflictClue = (packet) => packet.kind === "counterevidence" || packet.superseded === true;
  let chosen = ranked.slice(0, maxPackets);
  if (maxPackets > 1 && !chosen.some((entry) => isConflictClue(entry.packet))) {
    const conflict = ranked.find((entry) => isConflictClue(entry.packet));
    if (conflict) chosen = [...chosen.slice(0, maxPackets - 1), conflict];
  }
  const shown = chosen.map((entry) => entry.packet);
  const chosenSet = new Set(chosen);
  const omittedCounter = ranked.filter((entry) => !chosenSet.has(entry) &&
    entry.packet.kind === "counterevidence" && entry.packet.counterevidence_valid === true &&
    entry.packet.superseded !== true);
  const omittedCounterevidence = omittedCounter.length > 0;
  const showing = `showing ${shown.length} of ${total}`;
  const shownMeta = { shown, total, showing };
  const statusPayload = { uncertainty: accepted.uncertainty ?? "" };
  const packetHash = sha256({ query, trigger, max_packets: maxPackets, packets: shown, showing });
  const packetRef = `probe:${packetHash.slice(0, 16)}`;
  let status;
  let line;
  let reason = null;
  if (total > 0) {
    const hasValidCounter = shown.some((p) => p.kind === "counterevidence" &&
      p.counterevidence_valid && p.superseded !== true);
    status = hasValidCounter ? "counterevidence" : "evidence";
    line = probeStatusLine(status, {
      shown,
      total,
      showing,
      uncertainty: statusPayload.uncertainty,
    }, null, { full });
    if (omittedCounterevidence) {
      const nextMax = Math.max(total, maxPackets + omittedCounter.length);
      line = `${line} [omitted valid counterevidence: use --max-packets ${nextMax}]`;
    }
  } else if (errors.length) {
    status = "degraded";
    reason = errors[0].reason;
    line = `degraded: ${reason}`;
  } else if (rejected.length) {
    status = "degraded";
    const reasons = [...new Set(rejected.map((item) => item.reason))].sort();
    reason = `gate rejected: ${reasons.join(", ")}`;
    line = `degraded: ${reason}`;
  } else if (trigger !== null) {
    status = "uncertainty";
    const defaultLine = "[UNCERTAINTY] local memory has no matching record; verify source";
    line = accepted.uncertainty ?? defaultLine;
  } else {
    status = "idle";
    line = "idle";
  }
  if (status === "degraded" && fact.state === "ready") fact.state = "degraded";
  const hasPossible = shown.some((p) => p.kind === "counterevidence" && p.possible_conflict === true);
  const out = {
    operation: "probe",
    schema_version: "probe-v0",
    status,
    line,
    text: line,
    query,
    trigger,
    max_packets: maxPackets,
    budget_ms: budgetMs,
    full,
    showing,
    hash: packetHash,
    ref: packetRef,
    packets: shown,
    total_packets: total,
    rejected,
    backend: { state: status === "degraded" ? "degraded" : "ready", invoked, errors },
    memory_backend: { ...fact },
    reason,
    ...(omittedCounterevidence ? { omitted_counterevidence: true } : {}),
    possible_conflict: hasPossible || omittedCounterevidence || undefined,
    inconclusive: hasPossible || undefined,
    cost_ms: Math.max(0, Math.round(performance.now() - started)),
    side_effects_performed: sideEffects,
    business_files_touched: [],
  };
  if (!out.possible_conflict) {
    delete out.possible_conflict;
    delete out.inconclusive;
  }
  if (options.recordReceipt === true && companionDir) {
    const meta = {
      probe_hash: packetHash,
      query_hash: sha256(query),
      trigger,
      showing,
      status,
      packets: shown.map((packet) => ({
        kind: packet.kind,
        source_uri: packet.source_uri,
        source_span: packet.source_span,
        content_hash: packet.content_hash,
        against_hash: packet.against_hash ?? null,
        evidence_refs: packet.evidence_refs ?? [],
        scope: packet.scope,
        epoch: packet.epoch,
        trust: packet.trust,
        trigger: packet.trigger,
        expires_at: packet.expires_at,
        superseded: Boolean(packet.superseded),
        invalid_at: packet.invalid_at ?? null,
        provider: packet.provider ?? null,
        provider_rank: packet.provider_rank ?? null,
        rrf_score: packet.rrf_score ?? null,
        possible_conflict: Boolean(packet.possible_conflict),
      })),
    };
    appendReceipt(companionDir, {
      event: "probe",
      ref: packetRef,
      session_id: options.sessionId ?? "probe",
      reason: status,
      meta,
    });
    commitCompanion({ business: businessDir, companion: companionDir, message: "companion probe receipt" });
    sideEffects.push("receipt:receipts.jsonl", "companion-commit");
  }
  return out;
}

export const discoverPlugins = discoverPluginManifests;
export const loadPlugins = discoverPluginManifests;
export const runPlugin = invokePlugin;
export const testPlugin = invokePlugin;
