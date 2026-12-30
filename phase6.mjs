import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_KINDS,
  TRUST_RINGS,
  capabilityClaim,
  hostAdapterClaim,
  negotiateAdapters,
  sha256,
} from "./contracts.mjs";

export const PHASE6_SCHEMA_VERSION = "phase6-capability-v0";
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 1500;
export const DEFAULT_MAX_REDIRECTS = 0;

const MANIFEST_NAME =
  /(?:^adapter(?:[.-]manifest)?\.json$|\.adapter(?:[.-]manifest)?\.json$|adapter[.-]manifest\.json$)/i;
const SECRET_KEY_WORDS = [
  "api[_-]?key",
  "authorization",
  "cookie",
  "credential",
  "password",
  "passwd",
  "private[_-]?key",
  "secret",
  "token",
  "access[_-]?key",
  "refresh[_-]?token",
  "session[_-]?id",
].join("|");
const SECRET_KEY = new RegExp(`(?:${SECRET_KEY_WORDS})`, "i");
const INJECTION_KEY = new RegExp(
  "^(?:prompt|system_prompt|developer_prompt|instructions?|system_message|developer_message|override|policy_override)$",
  "i",
);
const SECRET_FIELD_TEXT = new RegExp(`(?:["']?(?:${SECRET_KEY_WORDS})["']?\\s*[:=])`, "i");
const SECRET_VALUE = new RegExp(
  [
    "bearer\\s+[A-Za-z0-9._~+/=-]{8,}",
    "(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}",
    `(?:${SECRET_KEY_WORDS})\\s*[:=]\\s*['"]?[A-Za-z0-9._~+/=-]{8,}`,
  ].join("|"),
  "i",
);
const PROMPT_INJECTION = new RegExp(
  [
    "ignore\\s+(?:all\\s+)?previous\\s+instructions?",
    "system\\s+prompt",
    "developer\\s+message",
    "reveal\\s+(?:the\\s+)?(?:secret|token|key)",
    "jailbreak",
    "you\\s+are\\s+now\\s+",
  ].join("|"),
  "i",
);

function required(value, fields, name) {
  for (const field of fields)
    if (value?.[field] === undefined || value?.[field] === null) throw new Error(`${name} requires ${field}`);
  return value;
}

function iso(value = new Date().toISOString()) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("timestamp must be an ISO date");
  return value;
}

function epoch(value = 0) {
  if (!Number.isInteger(value) || value < 0) throw new Error("epoch must be a non-negative integer");
  return value;
}

function redactSecrets(value, seen = new Set()) {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, seen));
  if (!value || typeof value !== "object")
    return typeof value === "string" && SECRET_VALUE.test(value) ? "[REDACTED]" : value;
  if (seen.has(value)) return "[CYCLE]";
  seen.add(value);
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) continue;
    output[key] = redactSecrets(child, seen);
  }
  return output;
}

function safeText(text) {
  return String(text)
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*)['"]?[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
}

function isPromptInjection(value) {
  return PROMPT_INJECTION.test(String(value));
}
function rejectInjectionFields(value, location = "root", seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (INJECTION_KEY.test(key)) throw new Error(`prompt-injection-field: ${location}.${key}`);
    rejectInjectionFields(child, `${location}.${key}`, seen);
  }
}
function rejectSecretFields(value, location = "root", seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) throw new Error(`adapter manifest contains secret field: ${location}.${key}`);
    rejectSecretFields(child, `${location}.${key}`, seen);
  }
}
function isSecretResponse(value) {
  const text = String(value);
  return SECRET_VALUE.test(text) || SECRET_FIELD_TEXT.test(text) || /-----BEGIN [A-Z ]+PRIVATE KEY-----/i.test(text);
}

function normalizeBoundaries(raw) {
  const input = raw.boundaries ?? raw.adapters ?? raw.components;
  if (!Array.isArray(input) || input.length === 0) throw new Error("manifest requires non-empty boundaries");
  const byKind = new Map();
  for (const item of input) {
    if (!item || typeof item !== "object" || !ADAPTER_KINDS.includes(item.kind ?? item.adapter_kind))
      throw new Error("manifest boundary kind must be cli, hook, skill, or mcp");
    const kind = item.kind ?? item.adapter_kind;
    if (byKind.has(kind)) throw new Error(`duplicate manifest boundary: ${kind}`);
    if (
      !Array.isArray(item.capabilities) ||
      item.capabilities.length === 0 ||
      item.capabilities.some((cap) => typeof cap !== "string" || !cap.trim())
    )
      throw new Error(`manifest boundary ${kind} requires capabilities`);
    const boundary = { ...item, kind, capabilities: [...new Set(item.capabilities.map(String))].sort() };
    delete boundary.command;
    delete boundary.exec;
    delete boundary.argv;
    byKind.set(kind, redactSecrets(boundary));
  }
  return [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

/** Validate a vendor-neutral, declarative adapter manifest. No command or
 * vendor catalogue is interpreted by this function. */
export function validateAdapterManifest(
  raw = {},
  { source = null, trust = "ring0_local", observedAt = new Date().toISOString() } = {},
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("adapter manifest must be an object");
  rejectInjectionFields(raw);
  rejectSecretFields(raw);
  required(raw, ["id", "version"], "AdapterManifest");
  if (typeof raw.id !== "string" || !raw.id.trim() || typeof raw.version !== "string" || !raw.version.trim())
    throw new Error("AdapterManifest id and version must be strings");
  if (trust !== undefined && !TRUST_RINGS.includes(trust)) throw new Error(`invalid trust ring: ${trust}`);
  const boundaries = normalizeBoundaries(raw);
  const manifest = redactSecrets({
    schema_version: PHASE6_SCHEMA_VERSION,
    id: raw.id,
    version: raw.version,
    boundaries,
    source: source ?? raw.source ?? null,
    trust,
    observed_at: iso(observedAt),
  });
  if (manifest.source && typeof manifest.source !== "string") throw new Error("manifest source must be a string");
  return manifest;
}

export function hostFingerprint({ pathEntries = [], staticDirs = [] } = {}) {
  return sha256({
    platform: process.platform,
    architecture: process.arch,
    runtime: process.version,
    path_entries: pathEntries.map(String),
    static_dirs: staticDirs.map(String).sort(),
  });
}

function manifestFile(file) {
  return MANIFEST_NAME.test(path.basename(file));
}

function readManifestFile(file, options) {
  const observedAt = iso(options.observedAt);
  try {
    const text = fs.readFileSync(file, "utf8");
    if (text.length > (options.maxManifestBytes ?? 256 * 1024))
      return { rejected: { source: file, reason: "manifest-too-large", observed_at: observedAt } };
    const raw = JSON.parse(text);
    const manifest = validateAdapterManifest(raw, { source: file, trust: options.trust ?? "ring0_local", observedAt });
    return {
      manifest,
      discovered: {
        id: manifest.id,
        version: manifest.version,
        source: file,
        reachable: true,
        observed_at: observedAt,
        trust: manifest.trust,
        freshness: "fresh",
        scope: "local",
      },
    };
  } catch (error) {
    return {
      rejected: {
        source: file,
        reason: isSecretResponse(error.message) ? "secret-manifest" : `invalid-manifest:${error.message}`,
        observed_at: observedAt,
        trust: options.trust ?? "ring0_local",
      },
    };
  }
}

function scanDirectory(directory, options, sourceKind) {
  const result = { manifests: [], discoveries: [], rejected: [] };
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    result.rejected.push({
      source: directory,
      reason: `unreachable:${error.code ?? "error"}`,
      source_kind: sourceKind,
    });
    return result;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !manifestFile(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const parsed = readManifestFile(file, options);
    if (parsed.manifest) result.manifests.push(parsed.manifest);
    if (parsed.discovered) result.discoveries.push({ ...parsed.discovered, source_kind: sourceKind });
    if (parsed.rejected) result.rejected.push({ ...parsed.rejected, source_kind: sourceKind });
  }
  return result;
}

/** Read only declaration files from PATH and explicitly supplied static
 * directories. It never executes an entrypoint or reads process environments
 * other than the PATH string supplied by the caller. */
export function discoverAdapters({
  pathValue = process.env.PATH ?? "",
  staticDirs = [],
  epoch: currentEpoch = 0,
  observedAt = new Date().toISOString(),
  includeProcessMetadata = false,
  maxManifestBytes,
} = {}) {
  const pathEntries = String(pathValue)
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  const normalizedStatic = [...new Set(staticDirs.map((item) => path.resolve(String(item))))];
  const host_fingerprint = hostFingerprint({ pathEntries, staticDirs: normalizedStatic });
  const options = {
    observedAt,
    epoch: epoch(currentEpoch),
    maxManifestBytes,
    pathTrust: "ring0_local",
    staticTrust: "ring1_workspace",
  };
  const all = { manifests: [], discoveries: [], rejected: [] };
  const seenDirectories = new Set();
  for (const directory of [...pathEntries, ...normalizedStatic]) {
    const resolvedDirectory = path.resolve(directory);
    if (seenDirectories.has(resolvedDirectory)) continue;
    seenDirectories.add(resolvedDirectory);
    const sourceKind = normalizedStatic.includes(resolvedDirectory) ? "explicit-static-dir" : "path";
    const part = scanDirectory(
      directory,
      { ...options, trust: sourceKind === "explicit-static-dir" ? options.staticTrust : options.pathTrust },
      sourceKind,
    );
    all.manifests.push(...part.manifests);
    all.discoveries.push(...part.discoveries);
    all.rejected.push(...part.rejected);
  }
  const dedup = new Map();
  for (const item of all.manifests) dedup.set(`${item.id}@${item.version}:${item.source}`, item);
  const manifests = [...dedup.values()].sort((a, b) =>
    `${a.id}@${a.version}:${a.source}`.localeCompare(`${b.id}@${b.version}:${b.source}`),
  );
  const claims = manifests.flatMap((manifest) =>
    manifest.boundaries.map((boundary) => ({
      capability: `adapter.${boundary.kind}`,
      source: "observed",
      confidence: 0.5,
      observed_at: manifest.observed_at,
      expires_at: new Date(Date.parse(manifest.observed_at) + 24 * 60 * 60 * 1000).toISOString(),
      scope: manifest.source,
      restrictions: ["read-only", "no-network", "no-execution"],
      fallback: "manual-review",
      evidence_ref: `manifest:${sha256({
        source: manifest.source,
        id: manifest.id,
        version: manifest.version,
        kind: boundary.kind,
      })}`,
      host_fingerprint,
      epoch: options.epoch,
      trust: manifest.trust,
      freshness: "fresh",
    })),
  );
  const result = {
    schema_version: PHASE6_SCHEMA_VERSION,
    host_fingerprint,
    epoch: options.epoch,
    source: "local-discovery",
    trust: "ring0_local",
    freshness: "fresh",
    scope: "local",
    manifests,
    discoveries: all.discoveries,
    rejected: all.rejected,
    capability_claims: claims,
    process_metadata: includeProcessMetadata
      ? {
          pid: process.pid,
          parent_pid: process.ppid,
          exec_path: process.execPath,
          node_version: process.version,
          platform: process.platform,
          architecture: process.arch,
        }
      : null,
    proposal: {
      type: "capability-discovery",
      status: all.rejected.length ? "degraded" : "proposal",
      read_only: true,
      side_effects: [],
      manifests: manifests.map((item) => ({ id: item.id, version: item.version, source: item.source })),
    },
  };
  result.receipt = phase6Receipt("discover", result, { observedAt });
  return result;
}

function loopback(hostname) {
  const normalized = String(hostname)
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "ip6-localhost" ||
    (net.isIP(normalized) === 4 && (normalized === "127.0.0.1" || normalized.startsWith("127."))) ||
    normalized === "::1"
  );
}

function allowlisted(url, allowlist = []) {
  if (loopback(url.hostname)) return true;
  return allowlist.some((item) => {
    try {
      const allowed = new URL(String(item));
      return (
        allowed.protocol === url.protocol &&
        allowed.hostname.toLowerCase() === url.hostname.toLowerCase() &&
        (allowed.port || (allowed.protocol === "https:" ? "443" : "80")) ===
          (url.port || (url.protocol === "https:" ? "443" : "80"))
      );
    } catch {
      return false;
    }
  });
}

function isAllowedEndpointUrl(url, allowlist = []) {
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !SECRET_KEY.test(url.search) &&
    allowlisted(url, allowlist)
  );
}

function endpointScope(url) {
  return `${url.protocol}//${url.host}`;
}

function evidenceId(raw) {
  return `probe:${sha256(raw).slice(0, 24)}`;
}

/** Construct a replayable evidence record without carrying response secrets. */
export function probeEvidence(raw = {}) {
  required(
    raw,
    ["capability", "host_fingerprint", "epoch", "source", "trust", "freshness", "scope", "observed_at", "status"],
    "ProbeEvidence",
  );
  epoch(raw.epoch);
  if (!TRUST_RINGS.includes(raw.trust)) throw new Error(`invalid trust ring: ${raw.trust}`);
  if (!["probe", "manifest", "local-discovery"].includes(raw.source))
    throw new Error(`invalid probe evidence source: ${raw.source}`);
  if (!["fresh", "stale", "unknown"].includes(raw.freshness))
    throw new Error(`invalid evidence freshness: ${raw.freshness}`);
  iso(raw.observed_at);
  const safe = redactSecrets({ ...raw });
  const withoutId = { ...safe };
  delete withoutId.evidence_id;
  delete withoutId.evidence_hash;
  const normalized = { ...safe, evidence_id: safe.evidence_id ?? evidenceId(withoutId) };
  const hashInput = { ...normalized };
  delete hashInput.evidence_hash;
  return { ...normalized, evidence_hash: sha256(hashInput) };
}

function claimFromEvidence(item, now) {
  const successful = item.status === "success";
  const observed = iso(item.observed_at);
  return capabilityClaim({
    capability: item.capability,
    source: "tested",
    confidence: successful ? 1 : 0.1,
    value: successful,
    observed_at: observed,
    expires_at: item.expires_at ?? new Date(Date.parse(observed) + 24 * 60 * 60 * 1000).toISOString(),
    scope: item.scope,
    restrictions: ["read-only", "no-authentication", "no-request-body"],
    fallback: "manual-review",
    evidence_ref: item.evidence_id,
    host_fingerprint: item.host_fingerprint,
    epoch: item.epoch,
    trust_ring: item.trust,
    freshness: item.freshness,
    probe_status: item.status,
    checked_at: now,
  });
}

/** Probe an endpoint only after the caller explicitly opts in. Requests have
 * no credentials, no body, bounded response bytes, bounded redirects, and a
 * localhost or exact allowlist check. */
export async function probeEndpoint(
  endpoint,
  {
    probe = false,
    allowlist = [],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    epoch: currentEpoch = 0,
    hostFingerprint: fingerprint = null,
    now = new Date().toISOString(),
  } = {},
) {
  const input = typeof endpoint === "string" ? { url: endpoint } : { ...(endpoint ?? {}) };
  const capability = String(input.capability ?? "endpoint.reachable");
  const host_fingerprint = fingerprint ?? hostFingerprint({});
  const observedAt = iso(now);
  const current = epoch(currentEpoch);
  const common = {
    capability,
    host_fingerprint,
    epoch: current,
    source: "probe",
    trust: "ring0_local",
    freshness: "fresh",
    scope: "unknown",
    observed_at: observedAt,
  };
  if (probe !== true)
    return {
      status: "disabled",
      reason: "probe-not-enabled",
      evidence: probeEvidence({ ...common, status: "disabled", freshness: "unknown", reason: "probe-not-enabled" }),
    };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000)
    return {
      status: "rejected",
      reason: "invalid-timeout",
      evidence: probeEvidence({ ...common, status: "rejected", freshness: "unknown", reason: "invalid-timeout" }),
    };
  if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0 || maxResponseBytes > 10 * 1024 * 1024)
    return {
      status: "rejected",
      reason: "invalid-response-limit",
      evidence: probeEvidence({
        ...common,
        status: "rejected",
        freshness: "unknown",
        reason: "invalid-response-limit",
      }),
    };
  let url;
  try {
    url = new URL(String(input.url));
  } catch {
    return {
      status: "rejected",
      reason: "invalid-url",
      evidence: probeEvidence({ ...common, status: "rejected", freshness: "unknown", reason: "invalid-url" }),
    };
  }
  if (!isAllowedEndpointUrl(url, allowlist))
    return {
      status: "rejected",
      reason: "endpoint-not-allowed",
      evidence: probeEvidence({
        ...common,
        scope: endpointScope(url),
        status: "rejected",
        freshness: "unknown",
        reason: "endpoint-not-allowed",
      }),
    };
  let currentUrl = url;
  let redirects = 0;
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0)
      return {
        status: "degraded",
        reason: "timeout",
        evidence: probeEvidence({
          ...common,
          scope: endpointScope(currentUrl),
          status: "degraded",
          reason: "timeout",
          redirects,
        }),
      };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: "application/json,text/plain;q=0.9,*/*;q=0.1" },
        credentials: "omit",
      });
      const scope = endpointScope(currentUrl);
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        try {
          await response.body?.cancel();
        } catch {}
        if (redirects >= maxRedirects)
          return {
            status: "rejected",
            reason: "redirect-limit",
            evidence: probeEvidence({ ...common, scope, status: "rejected", reason: "redirect-limit", redirects }),
          };
        let next;
        try {
          next = new URL(response.headers.get("location"), currentUrl);
        } catch {
          return {
            status: "rejected",
            reason: "redirect-not-allowed",
            evidence: probeEvidence({
              ...common,
              scope,
              status: "rejected",
              reason: "redirect-not-allowed",
              redirects,
            }),
          };
        }
        if (!isAllowedEndpointUrl(next, allowlist))
          return {
            status: "rejected",
            reason: "redirect-not-allowed",
            evidence: probeEvidence({
              ...common,
              scope,
              status: "rejected",
              reason: "redirect-not-allowed",
              redirect_to: endpointScope(next),
              redirects,
            }),
          };
        redirects += 1;
        currentUrl = next;
        continue;
      }
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes)
        return {
          status: "rejected",
          reason: "response-too-large",
          evidence: probeEvidence({
            ...common,
            scope,
            status: "rejected",
            reason: "response-too-large",
            bytes: declaredLength,
          }),
        };
      const reader = response.body?.getReader();
      let bytes = 0;
      const chunks = [];
      if (reader) {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > maxResponseBytes) {
            try {
              await reader.cancel();
            } catch {}
            return {
              status: "rejected",
              reason: "response-too-large",
              evidence: probeEvidence({ ...common, scope, status: "rejected", reason: "response-too-large", bytes }),
            };
          }
          chunks.push(part.value);
        }
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (isSecretResponse(body))
        return {
          status: "rejected",
          reason: "secret-response",
          evidence: probeEvidence({
            ...common,
            scope,
            status: "rejected",
            reason: "secret-response",
            response_status: response.status,
            bytes,
          }),
        };
      if (isPromptInjection(body))
        return {
          status: "degraded",
          reason: "prompt-injection",
          body: null,
          evidence: probeEvidence({
            ...common,
            scope,
            status: "degraded",
            reason: "prompt-injection",
            response_status: response.status,
            bytes,
          }),
        };
      const bodySafe = safeText(body);
      const result = {
        status: response.ok ? "success" : "degraded",
        reason: response.ok ? null : `http-${response.status}`,
        response_status: response.status,
        content_type: response.headers.get("content-type")?.split(";")[0] ?? null,
        bytes,
        body: bodySafe,
        elapsed_ms: Date.now() - started,
      };
      return {
        ...result,
        evidence: probeEvidence({
          ...common,
          scope,
          status: result.status,
          reason: result.reason,
          response_status: response.status,
          bytes,
          body_hash: sha256(bodySafe),
          redirects,
        }),
      };
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      const reason = timedOut ? "timeout" : "probe-failed";
      return {
        status: "degraded",
        reason,
        evidence: probeEvidence({
          ...common,
          scope: endpointScope(currentUrl),
          status: "degraded",
          reason,
          error: timedOut ? undefined : String(error?.code ?? error?.name ?? "error"),
        }),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function probeWithProposal(endpoint, options = {}) {
  const result = await probeEndpoint(endpoint, options);
  return {
    proposal: { type: "endpoint-probe", status: result.status, read_only: true, side_effects: [] },
    result,
    receipt: phase6Receipt("probe", result, { observedAt: options.now }),
  };
}

export function phase6Receipt(operation, payload, { observedAt = new Date().toISOString() } = {}) {
  const safe = redactSecrets({
    operation,
    status: payload?.proposal?.status ?? payload?.status ?? "proposed",
    observed_at: iso(observedAt),
    read_only: true,
    side_effects_performed: [],
    proposal_hash: sha256(payload?.proposal ?? payload),
  });
  return { receipt_id: `phase6-receipt:${sha256(safe).slice(0, 24)}`, ...safe };
}

/** Turn successful probe evidence and discovered declarations into the same
 * deterministic negotiation contract used in Phase 5. */
export function negotiatePhase6({
  discovery,
  probes = [],
  requiredCapabilities = [],
  planId = "phase6-plan",
  frameHash = "phase6-frame",
  now = new Date().toISOString(),
} = {}) {
  required(discovery, ["host_fingerprint", "epoch", "manifests"], "Phase6 discovery");
  const evidence = probes
    .map((item) => item?.evidence ?? item)
    .filter(Boolean)
    .map((item) => probeEvidence(item));
  const claims = evidence.map((item) => claimFromEvidence(item, now));
  const host = hostAdapterClaim({
    host_id: `host_${discovery.host_fingerprint.slice(0, 16)}`,
    harness: "phase6-local",
    adapter_kind: "cli",
    environment_fingerprint: discovery.host_fingerprint,
    epoch: epoch(discovery.epoch),
    capabilities: claims,
  });
  const candidates = discovery.manifests.flatMap((manifest) =>
    manifest.boundaries.map((boundary) => {
      const refs = evidence
        .filter(
          (item) => item.status === "success" && item.capability && boundary.capabilities.includes(item.capability),
        )
        .map((item) => item.evidence_id);
      return {
        candidate_id: `${manifest.id}:${boundary.kind}`,
        adapter_kind: boundary.kind,
        environment_fingerprint: discovery.host_fingerprint,
        epoch: discovery.epoch,
        capabilities: boundary.capabilities,
        source: "tested",
        evidence_refs: refs,
        permissions: [],
        trust_ring: manifest.trust ?? "invalid",
        owner: "agent",
      };
    }),
  );
  const proposal = negotiateAdapters(host, candidates, { requiredCapabilities, now, planId, frameHash });
  return {
    host,
    evidence,
    candidates,
    proposal,
    receipt: phase6Receipt("negotiate", { proposal }, { observedAt: now }),
  };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const command = args[0] ?? "discover";
  const has = (flag) => args.includes(flag);
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (command === "discover") {
    const result = discoverAdapters({
      staticDirs: args.filter((_, index) => args[index - 1] === "--static-dir"),
      includeProcessMetadata: has("--process-metadata"),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === "probe") {
    const endpoint = value("--url");
    if (!endpoint) throw new Error("probe requires --url");
    const result = await probeWithProposal(
      { url: endpoint, capability: value("--capability") ?? "endpoint.reachable" },
      { probe: has("--probe"), allowlist: args.filter((_, index) => args[index - 1] === "--allow") },
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else throw new Error(`unknown phase6 command: ${command}`);
}
