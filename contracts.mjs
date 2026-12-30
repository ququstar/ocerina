import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const SCHEMA_VERSION = "adapter-envelope-v0";
export const SOURCES = Object.freeze(["declared", "observed", "tested"]);
export const TRUST_RINGS = Object.freeze(["ring0_local", "ring1_workspace", "ring2_external"]);

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  return value;
}
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}
export function sha256(value) {
  return crypto
    .createHash("sha256")
    .update(typeof value === "string" ? value : canonicalJson(value))
    .digest("hex");
}
function required(value, fields, name) {
  for (const field of fields)
    if (value?.[field] === undefined || value?.[field] === null) throw new Error(`${name} requires ${field}`);
  return value;
}

export function capabilityClaim(raw = {}) {
  required(
    raw,
    [
      "capability",
      "source",
      "confidence",
      "observed_at",
      "expires_at",
      "scope",
      "restrictions",
      "fallback",
      "evidence_ref",
    ],
    "CapabilityClaim",
  );
  if (!SOURCES.includes(raw.source)) throw new Error(`invalid capability source: ${raw.source}`);
  return { ...raw };
}
export function hostEnvelope(raw = {}) {
  required(
    raw,
    [
      "host_id",
      "host_kind",
      "operating_system",
      "architecture",
      "runtime",
      "workspace_scope",
      "visible_entrypoints",
      "declared_capabilities",
      "observed_capabilities",
      "tested_capabilities",
      "adapter",
      "environment_fingerprint",
      "probe_policy",
    ],
    "HostEnvelope",
  );
  for (const field of ["declared_capabilities", "observed_capabilities", "tested_capabilities"]) {
    if (!Array.isArray(raw[field])) throw new Error(`HostEnvelope ${field} must be an array`);
    const expected = {
      declared_capabilities: "declared",
      observed_capabilities: "observed",
      tested_capabilities: "tested",
    }[field];
    raw[field].forEach((claim) => {
      capabilityClaim(claim);
      if (claim.source !== expected) throw new Error(`${field} claim source mismatch`);
      if (field === "tested_capabilities" && (!claim.evidence_ref || claim.confidence <= 0))
        throw new Error("tested claim requires trusted evidence_ref");
    });
  }
  return { ...raw };
}
export function installPlan(raw = {}) {
  required(
    raw,
    [
      "plan_id",
      "environment_fingerprint",
      "adapter",
      "schema_version",
      "components",
      "required_capabilities",
      "scope",
      "permissions",
      "side_effects",
      "preconditions",
      "rollback_recipe",
      "expires_at",
      "status",
    ],
    "InstallPlan",
  );
  const plan = { ...raw };
  delete plan.plan_hash;
  const computed = sha256(plan);
  if (raw.plan_hash !== undefined && raw.plan_hash !== computed) throw new Error("plan_hash mismatch");
  return { ...plan, plan_hash: computed };
}
export function artifact(raw = {}) {
  required(raw, ["artifact_ref", "content_hash", "source", "lifecycle"], "Artifact");
  return { ...raw };
}
export function evidence(raw = {}) {
  required(
    raw,
    ["artifact_ref", "source_span", "content_hash", "extractor", "taint", "trust_ring", "lifecycle", "qualification"],
    "Evidence",
  );
  if (!TRUST_RINGS.includes(raw.trust_ring)) throw new Error(`invalid trust ring: ${raw.trust_ring}`);
  return { ...raw };
}
export function receipt(raw = {}) {
  required(
    raw,
    [
      "receipt_id",
      "operation",
      "status",
      "idempotency_key",
      "before_snapshot",
      "after_receipt",
      "rollback_result",
      "pending_cleanup",
    ],
    "Receipt",
  );
  return { ...raw };
}
export function cleanup(raw = {}) {
  required(raw, ["cleanup_id", "status", "items"], "Cleanup");
  return { ...raw };
}

export function planWithoutSideEffects(
  envelope,
  { now = "2030-01-01T00:00:00.000Z", expiresAt = "2030-01-02T00:00:00.000Z" } = {},
) {
  return compileLeastPrivilegePlan(envelope, { now, expiresAt });
}

export function compileLeastPrivilegePlan(
  envelope,
  {
    requiredCapabilities = [],
    components = [],
    now = "2030-01-01T00:00:00.000Z",
    expiresAt = "2030-01-02T00:00:00.000Z",
  } = {},
) {
  hostEnvelope(envelope);
  const tested = new Set(
    envelope.tested_capabilities
      .filter((claim) => claim.source === "tested" && claim.confidence > 0)
      .map((claim) => claim.capability),
  );
  const requested = requiredCapabilities.length
    ? requiredCapabilities
    : envelope.tested_capabilities.map((claim) => claim.capability);
  const missing = requested.filter(
    (capability) => !tested.has(typeof capability === "string" ? capability : capability.capability),
  );
  const plan = installPlan({
    plan_id: `plan_${sha256({
      host_id: envelope.host_id,
      environment_fingerprint: envelope.environment_fingerprint,
      requested,
    }).slice(0, 16)}`,
    environment_fingerprint: envelope.environment_fingerprint,
    adapter: envelope.adapter,
    schema_version: SCHEMA_VERSION,
    components,
    required_capabilities: requested,
    scope: envelope.workspace_scope,
    permissions: [],
    side_effects: [],
    preconditions: [{ type: "environment_fingerprint", value: envelope.environment_fingerprint }],
    rollback_recipe: [],
    expires_at: expiresAt,
    status: missing.length ? "degraded" : "proposal",
    degraded_reasons: missing.map((capability) => ({
      capability: typeof capability === "string" ? capability : capability.capability,
      reason: "missing-tested-capability",
      fallback: "manual-review",
    })),
    generated_at: now,
  });
  return plan;
}

export function validatePlan(plan, envelope, { now = "2030-01-01T00:00:00.000Z" } = {}) {
  hostEnvelope(envelope);
  const reasons = [];
  const expectedHash = sha256(Object.fromEntries(Object.entries(plan).filter(([key]) => key !== "plan_hash")));
  if (plan.plan_hash !== expectedHash) reasons.push("hash-mismatch");
  if (Date.parse(now) >= Date.parse(plan.expires_at)) reasons.push("expired");
  if (plan.environment_fingerprint !== envelope.environment_fingerprint) reasons.push("environment-drift");
  return {
    status: reasons.length
      ? reasons.includes("hash-mismatch")
        ? "hash_mismatch"
        : reasons.includes("expired")
          ? "expired"
          : "stale"
      : "valid",
    plan_id: plan.plan_id,
    plan_hash: plan.plan_hash,
    reasons,
  };
}

export function approvalStub(
  plan,
  { approved = false, actor = "human", decidedAt = "2030-01-01T00:00:00.000Z", reason = "", envelope = null } = {},
) {
  const normalized = installPlan(plan);
  let decision = approved;
  let finalReason = reason;
  if (approved) {
    if (!envelope) {
      decision = false;
      finalReason ||= "environment required";
    } else {
      const validation = validatePlan(normalized, envelope, { now: decidedAt });
      if (validation.status !== "valid") {
        decision = false;
        finalReason ||= validation.status;
      }
      if (normalized.status !== "proposal") {
        decision = false;
        finalReason ||= `plan status ${normalized.status}`;
      }
    }
  }
  return {
    approval_id: `approval_${sha256({
      plan_id: normalized.plan_id,
      plan_hash: normalized.plan_hash,
      actor,
      decidedAt,
    }).slice(0, 16)}`,
    plan_id: normalized.plan_id,
    plan_hash: normalized.plan_hash,
    decision: decision ? "approved" : "rejected",
    status: decision ? "approved" : "rejected",
    actor,
    decided_at: decidedAt,
    reason: finalReason,
    side_effects_performed: [],
  };
}

export function profileHost({ workspace = process.cwd(), declaredCapabilities = [], probePolicy = "read-only" } = {}) {
  const observedAt = "2030-01-01T00:00:00.000Z";
  const expiresAt = "2030-01-02T00:00:00.000Z";
  const visibleEntrypoints = [];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (!fs.existsSync(dir)) continue;
    for (const candidate of process.platform === "win32" ? ["node.exe", "git.exe"] : ["node", "git"])
      if (fs.existsSync(path.join(dir, candidate))) visibleEntrypoints.push(candidate.replace(/\.exe$/, ""));
  }
  const uniqueEntrypoints = [...new Set(visibleEntrypoints)].sort();
  const claim = (capability, source, confidence, fallback = null, evidence_ref = `probe:${capability}`) =>
    capabilityClaim({
      capability,
      source,
      confidence,
      observed_at: observedAt,
      expires_at: expiresAt,
      scope: workspace,
      restrictions: ["read-only", "no-network", "no-privilege-escalation"],
      fallback,
      evidence_ref,
    });
  const declared = declaredCapabilities.map((item) => capabilityClaim(item));
  const observed = [
    claim("filesystem.read", "observed", 0.99, "degraded"),
    ...(uniqueEntrypoints.includes("node") ? [claim("runtime.node", "observed", 0.99, "degraded")] : []),
  ];
  const tested = [
    claim("workspace.reachable", "tested", fs.existsSync(workspace) ? 1 : 0, "degraded", `workspace:${workspace}`),
  ];
  const base = {
    host_id: `host_${sha256({ platform: process.platform, arch: process.arch, workspace }).slice(0, 16)}`,
    host_kind: "cli",
    operating_system: process.platform,
    architecture: process.arch,
    runtime: `node ${process.version}`,
    workspace_scope: workspace,
    visible_entrypoints: uniqueEntrypoints,
    declared_capabilities: declared,
    observed_capabilities: observed,
    tested_capabilities: tested,
    adapter: { id: "adapter-envelope-v0", version: "0.1.0" },
    probe_policy: { mode: probePolicy, side_effects: [], credentials: false, network: false },
  };
  return { ...base, environment_fingerprint: sha256(base) };
}
export function replayEnvelope(serialized) {
  const parsed = typeof serialized === "string" ? JSON.parse(serialized) : serialized;
  const { environment_fingerprint: ignored, ...base } = parsed;
  return hostEnvelope({ ...base, environment_fingerprint: sha256(base) });
}

// Phase 5 keeps host negotiation deliberately smaller than an installer.  These
// contracts describe evidence-backed candidates and produce records only.  They
// never discover a vendor, execute a command, contact a network, or mutate a
// business workspace.
export const ADAPTER_KINDS = Object.freeze(["cli", "hook", "skill", "mcp"]);
export const NEGOTIATION_CAPABILITIES = Object.freeze([
  "message_roundtrip",
  "structured_output",
  "tool_call",
  "tool_result",
  "pre_turn_injection",
  "post_turn_observation",
  "hook_registration",
  "streaming",
  "cancellation",
  "token_usage",
  "multimodal_input",
  "context_replacement",
  "isolated_session",
  "handoff",
  "persistent_thread",
  // Local doctor facts are useful evidence too, even though they do not grant
  // an adapter permission by themselves.
  "workspace.reachable",
  "filesystem.read",
  "runtime.node",
]);
const NEGOTIATION_CAPABILITY_SET = new Set(NEGOTIATION_CAPABILITIES);
const TRUST_SCORE = Object.freeze({ ring0_local: 3, ring1_workspace: 2, ring2_external: 1 });
const BOUNDARY_SCORE = Object.freeze({ cli: 0, hook: 1, skill: 2, mcp: 3 });
const INJECTION_FIELD = new RegExp(
  "^(?:prompt|system_prompt|developer_prompt|instructions?|system_message|developer_message|override|policy_override)$",
  "i",
);

function rejectPromptInjectionFields(value, location = "root", seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (INJECTION_FIELD.test(key)) throw new Error(`prompt-injection-field: ${location}.${key}`);
    rejectPromptInjectionFields(child, `${location}.${key}`, seen);
  }
}

function adapterKind(raw) {
  const kind = raw?.adapter_kind ?? raw?.kind ?? raw?.boundary;
  if (!ADAPTER_KINDS.includes(kind)) throw new Error(`invalid adapter kind: ${kind}`);
  return kind;
}

function epochValue(value, name = "epoch") {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function evidenceDate(value, name) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error(`${name} must be an ISO date`);
  return value;
}

function capabilityName(raw) {
  const name = typeof raw === "string" ? raw : (raw?.capability ?? raw?.name);
  if (typeof name !== "string" || !name.trim()) throw new Error("capability requires a name");
  return name;
}

function testedEvidence(raw, { allowUnknown = true } = {}) {
  const item = typeof raw === "string" ? { capability: raw } : { ...raw };
  const name = capabilityName(item);
  if (!allowUnknown && !NEGOTIATION_CAPABILITY_SET.has(name)) throw new Error(`unknown capability: ${name}`);
  if (item.source !== "tested") throw new Error(`capability ${name} requires tested evidence`);
  if (!Number.isFinite(item.confidence) || item.confidence <= 0 || item.confidence > 1)
    throw new Error(`invalid confidence for ${name}`);
  if (typeof item.evidence_ref !== "string" || !item.evidence_ref.trim())
    throw new Error(`capability ${name} requires evidence_ref`);
  evidenceDate(item.observed_at, `${name}.observed_at`);
  evidenceDate(item.expires_at, `${name}.expires_at`);
  if (item.trust_ring !== undefined && !TRUST_RINGS.includes(item.trust_ring))
    throw new Error(`invalid trust ring for ${name}: ${item.trust_ring}`);
  return { ...item, capability: name, value: item.value === undefined ? true : item.value };
}

/** Validate a host's evidence-backed adapter claim.  Unknown capability names
 * are retained as evidence and rejected during candidate selection, never
 * guessed into a supported protocol. */
export function hostAdapterClaim(raw = {}) {
  rejectPromptInjectionFields(raw);
  required(raw, ["host_id", "environment_fingerprint"], "HostAdapterClaim");
  const kind = adapterKind(raw);
  const claims = raw.capabilities ?? raw.capability_claims;
  if (!Array.isArray(claims)) throw new Error("HostAdapterClaim requires capabilities array");
  const normalized = claims.map((claim) => testedEvidence(claim));
  const byName = new Map();
  for (const claim of normalized) {
    const prior = byName.get(claim.capability);
    if (prior && JSON.stringify(prior.value) !== JSON.stringify(claim.value))
      throw new Error(`conflicting capability evidence: ${claim.capability}`);
    byName.set(claim.capability, claim);
  }
  const epoch = epochValue(raw.epoch ?? raw.revocation_epoch);
  const environment = String(raw.environment_fingerprint);
  if (!environment) throw new Error("HostAdapterClaim requires environment_fingerprint");
  if (raw.source !== undefined && raw.source !== "tested") throw new Error("HostAdapterClaim requires tested source");
  const evidenceRefs = [...new Set(normalized.map((claim) => claim.evidence_ref))].sort();
  return {
    ...raw,
    adapter_kind: kind,
    capabilities: normalized,
    capability_claims: normalized,
    evidence_refs: [
      ...new Set([...(Array.isArray(raw.evidence_refs) ? raw.evidence_refs : []), ...evidenceRefs]),
    ].sort(),
    epoch,
    revocation_epoch: epoch,
    source: raw.source ?? "tested",
    harness: raw.harness ?? raw.harness_id ?? "unknown",
  };
}

function candidatePermissionsSafe(raw) {
  const permissions = raw.permissions ?? [];
  if (!Array.isArray(permissions)) throw new Error("AdapterCandidate permissions must be an array");
  const unsafe = permissions.some((item) =>
    /(?:write|network|exec|admin|secret|credential|external)/i.test(String(item)),
  );
  if (unsafe || raw.external_side_effects === true || (Array.isArray(raw.side_effects) && raw.side_effects.length))
    throw new Error("AdapterCandidate exceeds read-only permissions");
  return permissions;
}

/** Validate one candidate at a common CLI, hook, skill, or MCP boundary. */
export function adapterCandidate(raw = {}) {
  rejectPromptInjectionFields(raw);
  required(raw, ["candidate_id", "environment_fingerprint", "capabilities", "source"], "AdapterCandidate");
  const kind = adapterKind(raw);
  const epoch = raw.epoch ?? raw.revocation_epoch;
  epochValue(epoch);
  const evidenceRefs = raw.evidence_refs ?? raw.source_refs;
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0)
    throw new Error("AdapterCandidate requires a non-empty capabilities array");
  const capabilities = raw.capabilities.map((item) => {
    const value = typeof item === "string" ? { capability: item } : { ...item };
    const name = capabilityName(value);
    if (value.source !== undefined && value.source !== "tested")
      throw new Error(`candidate capability ${name} requires tested source`);
    if (
      value.confidence !== undefined &&
      (!Number.isFinite(value.confidence) || value.confidence <= 0 || value.confidence > 1)
    )
      throw new Error(`invalid candidate confidence for ${name}`);
    return { ...value, capability: name, value: value.value === undefined ? true : value.value };
  });
  if (raw.source !== "tested" && raw.source?.kind !== "tested")
    throw new Error("AdapterCandidate requires tested source");
  if (
    !Array.isArray(evidenceRefs) ||
    evidenceRefs.length === 0 ||
    evidenceRefs.some((ref) => typeof ref !== "string" || !ref.trim())
  )
    throw new Error("AdapterCandidate requires evidence_refs");
  const trustRing = raw.trust_ring ?? "ring0_local";
  if (!TRUST_RINGS.includes(trustRing)) throw new Error(`invalid trust ring: ${trustRing}`);
  return {
    ...raw,
    candidate_id: String(raw.candidate_id),
    adapter_kind: kind,
    capabilities,
    permissions: candidatePermissionsSafe(raw),
    side_effects: [],
    external_side_effects: false,
    read_only: true,
    trust_ring: trustRing,
    epoch,
    evidence_refs: [...new Set(evidenceRefs)].sort(),
    source: raw.source,
    owner: raw.owner ?? raw.agent_owner ?? "agent",
  };
}

function proposalBody(raw) {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "proposal_hash"));
}

/** Validate a read-only negotiation proposal. */
export function negotiationProposal(raw = {}) {
  rejectPromptInjectionFields(raw);
  required(
    raw,
    ["proposal_id", "environment_fingerprint", "epoch", "candidates", "status", "plan_id", "frame_hash"],
    "NegotiationProposal",
  );
  if (!Array.isArray(raw.candidates)) throw new Error("NegotiationProposal candidates must be an array");
  const candidates = raw.candidates.map((item) => adapterCandidate(item));
  if (!["proposal", "degraded", "rejected"].includes(raw.status))
    throw new Error(`invalid negotiation status: ${raw.status}`);
  if (
    raw.selected_candidate !== null &&
    raw.selected_candidate !== undefined &&
    !candidates.some(
      (item) =>
        item.candidate_id ===
        (typeof raw.selected_candidate === "string" ? raw.selected_candidate : raw.selected_candidate.candidate_id),
    )
  )
    throw new Error("selected candidate is not in candidates");
  if (raw.permissions && raw.permissions.length) throw new Error("NegotiationProposal permissions must be empty");
  if (raw.side_effects && raw.side_effects.length) throw new Error("NegotiationProposal side_effects must be empty");
  if (raw.owner !== undefined && raw.owner !== "agent") throw new Error("NegotiationProposal must be agent-owned");
  const proposal = {
    ...raw,
    candidates,
    selected_candidate: raw.selected_candidate === undefined ? null : raw.selected_candidate,
    permissions: [],
    side_effects: [],
    read_only: true,
    agent_owned: true,
    owner: raw.owner ?? "agent",
    epoch: epochValue(raw.epoch),
  };
  const hash = sha256(proposalBody(proposal));
  if (raw.proposal_hash !== undefined && raw.proposal_hash !== hash) throw new Error("proposal_hash mismatch");
  return { ...proposal, proposal_hash: hash };
}

function candidateAssessment(candidate, host, requiredCapabilities, expectedEpoch, now = "2030-01-01T00:00:00.000Z") {
  const reasons = [];
  if (candidate.environment_fingerprint !== host.environment_fingerprint) reasons.push("environment-drift");
  if (candidate.epoch !== expectedEpoch) reasons.push(candidate.epoch < expectedEpoch ? "old-epoch" : "future-epoch");
  if (candidate.trust_ring === "ring2_external") reasons.push("low-trust-source");
  const hostClaims = new Map(host.capabilities.map((item) => [item.capability, item]));
  const candidateNames = candidate.capabilities.map((item) => item.capability);
  for (const name of candidateNames) {
    if (!NEGOTIATION_CAPABILITY_SET.has(name)) reasons.push(`unknown-capability:${name}`);
    const evidence = hostClaims.get(name);
    if (!evidence) reasons.push(`untested-capability:${name}`);
    else if (evidence.value === false) reasons.push(`conflicting-capability:${name}`);
    else if (Date.parse(now) >= Date.parse(evidence.expires_at)) reasons.push(`expired-evidence:${name}`);
    else if (evidence.trust_ring && evidence.trust_ring === "ring2_external")
      reasons.push(`low-trust-evidence:${name}`);
    else if (!candidate.evidence_refs.includes(evidence.evidence_ref)) reasons.push(`unproven-source:${name}`);
  }
  for (const name of requiredCapabilities) {
    if (!candidateNames.includes(name) || !hostClaims.has(name) || hostClaims.get(name).value === false)
      reasons.push(`missing-required:${name}`);
  }
  return [...new Set(reasons)];
}

/** Deterministically select the safest candidate from tested evidence only. */
export function negotiateAdapters(
  rawHost,
  rawCandidates = [],
  {
    requiredCapabilities = [],
    now = "2030-01-01T00:00:00.000Z",
    planId = null,
    frameHash = null,
    owner = "agent",
  } = {},
) {
  let host;
  try {
    host = hostAdapterClaim(rawHost);
  } catch (error) {
    return negotiationProposal({
      proposal_id: `proposal_${sha256({ rawHost, rawCandidates }).slice(0, 16)}`,
      environment_fingerprint: rawHost?.environment_fingerprint ?? "unknown",
      epoch: Number.isInteger(rawHost?.epoch) ? rawHost.epoch : 0,
      candidates: [],
      selected_candidate: null,
      status: "rejected",
      reasons: [error.message],
      required_capabilities: requiredCapabilities,
      generated_at: now,
      plan_id: planId ?? "unbound",
      frame_hash: frameHash ?? "unbound",
      owner,
    });
  }
  if (!Array.isArray(rawCandidates)) throw new Error("negotiateAdapters candidates must be an array");
  const required = requiredCapabilities.map(capabilityName);
  const assessed = [];
  for (const raw of rawCandidates) {
    try {
      const candidate = adapterCandidate(raw);
      const reasons = candidateAssessment(candidate, host, required, host.epoch, now);
      const names = candidate.capabilities.map((item) => item.capability);
      const confidence = names.reduce(
        (sum, name) => sum + (host.capabilities.find((item) => item.capability === name)?.confidence ?? 0),
        0,
      );
      assessed.push({
        candidate,
        reasons,
        score: reasons.length
          ? null
          : Math.round(confidence * 1000) +
            TRUST_SCORE[candidate.trust_ring] * 10 +
            (BOUNDARY_SCORE[candidate.adapter_kind] ?? 0),
        confidence,
      });
    } catch (error) {
      assessed.push({ candidate: null, reasons: [`invalid-candidate:${error.message}`], score: null, raw });
    }
  }
  assessed.sort(
    (a, b) =>
      (b.score ?? -1) - (a.score ?? -1) ||
      String(a.candidate?.candidate_id ?? a.raw?.candidate_id ?? "").localeCompare(
        String(b.candidate?.candidate_id ?? b.raw?.candidate_id ?? ""),
      ),
  );
  const valid = assessed.find((item) => item.score !== null);
  const safeCandidates = assessed
    .filter((item) => item.candidate)
    .map((item) => ({ ...item.candidate, negotiation_reasons: item.reasons, negotiation_score: item.score }));
  const status = valid ? "proposal" : safeCandidates.length || rawCandidates.length ? "degraded" : "rejected";
  const reasons = assessed
    .flatMap((item) => item.reasons)
    .filter((reason, index, all) => all.indexOf(reason) === index);
  return negotiationProposal({
    proposal_id: `proposal_${sha256({
      host_id: host.host_id,
      environment_fingerprint: host.environment_fingerprint,
      epoch: host.epoch,
      required,
    }).slice(0, 16)}`,
    environment_fingerprint: host.environment_fingerprint,
    epoch: host.epoch,
    candidates: safeCandidates,
    selected_candidate: valid?.candidate.candidate_id ?? null,
    status,
    reasons,
    required_capabilities: required,
    source: host.evidence_refs,
    generated_at: now,
    plan_id: planId ?? "unbound",
    frame_hash: frameHash ?? "unbound",
    owner,
    expires_at: host.capabilities.reduce(
      (earliest, item) =>
        !earliest || Date.parse(item.expires_at) < Date.parse(earliest) ? item.expires_at : earliest,
      null,
    ),
  });
}

export function validateNegotiationProposal(
  proposal,
  { environmentFingerprint, epoch, now = "2030-01-01T00:00:00.000Z" } = {},
) {
  let normalized;
  try {
    normalized = negotiationProposal(proposal);
  } catch (error) {
    const hashMismatch = /proposal_hash mismatch/.test(error.message);
    return {
      status: hashMismatch ? "hash_mismatch" : "rejected",
      proposal_id: proposal?.proposal_id,
      reasons: [hashMismatch ? "hash-mismatch" : error.message],
    };
  }
  const reasons = [];
  if (normalized.proposal_hash !== sha256(proposalBody(normalized))) reasons.push("hash-mismatch");
  if (environmentFingerprint !== undefined && normalized.environment_fingerprint !== environmentFingerprint)
    reasons.push("environment-drift");
  if (epoch !== undefined && normalized.epoch !== epoch)
    reasons.push(normalized.epoch < epoch ? "old-epoch" : "future-epoch");
  if (normalized.expires_at && Date.parse(now) >= Date.parse(normalized.expires_at)) reasons.push("expired");
  return {
    status: reasons.length ? (reasons.includes("hash-mismatch") ? "hash_mismatch" : "stale") : "valid",
    proposal_id: normalized.proposal_id,
    proposal_hash: normalized.proposal_hash,
    reasons,
  };
}

function proposalAction(proposal, action, options = {}) {
  const normalized = negotiationProposal(proposal);
  const validation = validateNegotiationProposal(normalized, options);
  return {
    action,
    proposal_id: normalized.proposal_id,
    proposal_hash: normalized.proposal_hash,
    validation,
    executed: false,
    side_effects_performed: [],
    next_record: {
      type: `negotiation.${action}`,
      status: validation.status === "valid" ? "recorded" : "rejected",
      proposal_id: normalized.proposal_id,
      proposal_hash: normalized.proposal_hash,
      owner: "agent",
    },
  };
}

export function commitNegotiationProposal(proposal, options = {}) {
  return proposalAction(proposal, "commit", options);
}
export function executeNegotiationProposal(proposal, options = {}) {
  return proposalAction(proposal, "execute", options);
}
export const validateHostAdapterClaim = hostAdapterClaim;
export const validateAdapterCandidate = adapterCandidate;
export const negotiateAdapter = negotiateAdapters;
export const commitAdapterProposal = commitNegotiationProposal;
export const executeAdapterProposal = executeNegotiationProposal;
