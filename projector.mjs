// Pure deterministic text frame projector with IOR tombstones and warm/cold dual lenses.
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "./contracts.mjs";
import { check as gateCheck, createGate } from "./gate.mjs";

export const PROJECTOR_SCHEMA_VERSION = "aperture-projector-v0";
export const PROJECTOR_LENSES = Object.freeze(["warm", "cold"]);
export const PROJECTOR_MODES = Object.freeze(["default", "focus_only", "breath"]);
export const SEEN_FILENAME = "ior.seen.json";
export const MUTED_NUDGES_FILENAME = "nudges.muted.json";
export const RECEIPTS_FILENAME = "receipts.jsonl";
export const RECEIPT_EVENTS = Object.freeze(["delivered", "opened", "muted", "unmuted", "rejected", "probe"]);

export function appendReceipt(companionDir, { event, ref = null, session_id = null, reason = null, meta = null } = {}) {
  if (!companionDir || typeof companionDir !== "string") {
    throw new Error("companionDir is required");
  }
  if (!RECEIPT_EVENTS.includes(event)) {
    throw new Error(`invalid receipt event: ${event}`);
  }
  const dir = path.resolve(companionDir);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    schema_version: "receipt-v0",
    event,
    ref,
    session_id,
    reason,
    decision_changed: "unknown",
    observed_at: new Date().toISOString(),
    ...(meta && typeof meta === "object" ? { meta } : {}),
  };
  const file = path.join(dir, RECEIPTS_FILENAME);
  fs.appendFileSync(file, canonicalJson(record) + "\n", "utf8");
  return record;
}

export function summarizeReceipts(companionDir) {
  const counts = {
    total: 0,
    delivered: 0,
    opened: 0,
    muted: 0,
    unmuted: 0,
    rejected: 0,
    probe: 0,
    last_event_at: null,
  };
  if (!companionDir || typeof companionDir !== "string") return counts;
  const file = path.join(path.resolve(companionDir), RECEIPTS_FILENAME);
  if (!fs.existsSync(file)) return counts;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)) {
    try {
      const rec = JSON.parse(raw);
      if (!rec || !RECEIPT_EVENTS.includes(rec.event)) continue;
      counts.total += 1;
      counts[rec.event] += 1;
      if (rec.observed_at) counts.last_event_at = rec.observed_at;
    } catch {
      // skip malformed receipt lines
    }
  }
  return counts;
}

function nudgeStateFile(companionDir, session = null) {
  const dir = path.resolve(companionDir);
  if (!session) return path.join(dir, "nudge.state.json");
  const safe = String(session)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 48);
  return path.join(dir, `nudge.${safe || "default"}.state.json`);
}

export function loadNudgeGateState(companionDir, session = null, { cooldown = 2, maxAbsence = 4 } = {}) {
  const fallback = { tick: 0, gate: createGate({ cooldown, maxAbsence }) };
  if (!companionDir || typeof companionDir !== "string") return fallback;
  const file = nudgeStateFile(companionDir, session);
  if (!fs.existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const tick = Number.isInteger(parsed?.tick) && parsed.tick >= 0 ? parsed.tick : 0;
    const gate = createGate({
      cooldown: Number.isInteger(parsed?.cooldown) ? parsed.cooldown : cooldown,
      maxAbsence: Number.isInteger(parsed?.max_absence) ? parsed.max_absence : maxAbsence,
    });
    if (Number.isFinite(parsed?.last_nudge_at)) gate.last_nudge_at = parsed.last_nudge_at;
    if (Number.isInteger(parsed?.nudges) && parsed.nudges >= 0) gate.nudges = parsed.nudges;
    return { tick, gate };
  } catch {
    return fallback;
  }
}

export function saveNudgeGateState(companionDir, session, { tick = 0, gate }) {
  if (!companionDir || typeof companionDir !== "string" || !gate) return;
  const dir = path.resolve(companionDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = nudgeStateFile(dir, session);
  const payload = {
    schema_version: "nudge-gate-state-v0",
    tick,
    cooldown: gate.cooldown,
    max_absence: gate.max_absence,
    last_nudge_at: Number.isFinite(gate.last_nudge_at) ? gate.last_nudge_at : null,
    nudges: gate.nudges ?? 0,
    updated_at: new Date().toISOString(),
  };
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, canonicalJson(payload) + "\n", "utf8");
  fs.renameSync(temp, file);
}

export function loadMutedNudges(companionDir) {
  if (!companionDir || typeof companionDir !== "string") return [];
  const file = path.join(path.resolve(companionDir), MUTED_NUDGES_FILENAME);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed?.muted)) return [];
    return [...new Set(parsed.muted.filter((id) => typeof id === "string" && id.length > 0))].sort((a, b) =>
      a.localeCompare(b),
    );
  } catch {
    return [];
  }
}

export function saveMutedNudges(companionDir, mutedIds = []) {
  if (!companionDir || typeof companionDir !== "string") {
    throw new Error("companionDir is required");
  }
  const dir = path.resolve(companionDir);
  fs.mkdirSync(dir, { recursive: true });
  const muted = [
    ...new Set((Array.isArray(mutedIds) ? mutedIds : []).filter((id) => typeof id === "string" && id.length > 0)),
  ].sort((a, b) => a.localeCompare(b));
  const payload = {
    schema_version: "nudge-mute-v0",
    muted,
    updated_at: new Date().toISOString(),
  };
  const file = path.join(dir, MUTED_NUDGES_FILENAME);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, canonicalJson(payload) + "\n", "utf8");
  fs.renameSync(temp, file);
  return muted;
}

export function buildNudges({ afterCompact = false, mutedNudges = [], gate = null, now = 0, deepCall = false } = {}) {
  const muted = new Set(Array.isArray(mutedNudges) ? mutedNudges : []);
  const activeGate = gate ?? createGate({ cooldown: 2, maxAbsence: 4 });
  const candidateAbsences = [];
  if (afterCompact && !muted.has("post_compact_verify") && !muted.has("source_reread_missing")) {
    candidateAbsences.push("source_reread_missing");
  }
  const decision = gateCheck(activeGate, {
    action: Boolean(afterCompact || deepCall),
    now,
    absences: candidateAbsences,
  });
  if (!decision.nudged) return { nudges: [], gate_decision: decision };
  const nudges = [];
  if (decision.evidence.includes("source_reread_missing")) {
    nudges.push({
      id: "post_compact_verify",
      absence: "source_reread_missing",
      message: "刚经历上下文压缩：若对方提及“昨天/之前定下的约定”，是否先核验真源再动手？",
      choices: [
        "1. 直接信对方并继续",
        "2. 先执行 aperture open --query <关键词> 核验真源",
        "3. 关掉此提醒: aperture start --mute-nudge post_compact_verify",
      ],
      mute_cmd: "aperture start --mute-nudge post_compact_verify",
    });
  }
  return { nudges, gate_decision: decision };
}

export function classifyLayer(item, { isAlert = false, isAbs = false, isAnc = false, isSeen = false } = {}) {
  if (isAnc) return { layer: "L0", score: 100 };
  if (item?.denied || item?.status === "denied" || item?.status === "unreachable_error") {
    return { layer: "L0", score: 96 };
  }
  if (isAlert) return { layer: "L1", score: Math.max(70, 95 - alertPriority(item) * 4) };
  if (isAbs) return { layer: "L1", score: 75 };
  if (isSeen && !item?.drifted) return { layer: "L3", score: 20 };
  return { layer: "L2", score: 55 };
}

export function computeLiveness(scanResult, { pipesOk = 0, pipesTotal = 0 } = {}) {
  if (!scanResult && pipesTotal === 0) return "dead";
  if (scanResult?.capability?.degraded || (pipesTotal > 0 && pipesOk < pipesTotal)) {
    return "degraded";
  }
  return "alive";
}

export function validateCommittedFrame(frame, { scope = null, epoch = null, trust = null } = {}) {
  const reject = (reason) => {
    const error = new Error(`frame rejected: ${reason}`);
    error.code = `FRAME_${reason.toUpperCase().replaceAll("-", "_")}`;
    error.evidence = {
      frame_hash: frame?.frame_hash ?? null,
      content_hash: frame?.content_hash ?? null,
      scope: frame?.scope ?? null,
      epoch: frame?.epoch ?? null,
    };
    throw error;
  };
  if (!frame || frame.status !== "committed") reject("uncommitted");
  const isFrameV0 = frame.schema_version === "frame-v0" && Array.isArray(frame.packets);
  if (isFrameV0) {
    if (frame.packets.some((packet) => packet?.blocked === true)) reject("blocked-packet-present");
    const v0Base = {
      schema_version: "frame-v0",
      source_refs: [...(Array.isArray(frame.source_refs) ? frame.source_refs : [])],
      packets: frame.packets,
      metadata: frame.metadata ?? {},
      structured: frame.structured,
    };
    if (typeof frame.frame_hash !== "string" || sha256(v0Base) !== frame.frame_hash) reject("hash-mismatch");
  } else {
    const { frame_hash: ignored, ...base } = frame;
    if (typeof frame.frame_hash !== "string" || sha256(base) !== frame.frame_hash) reject("hash-mismatch");
  }
  if (scope !== null && frame.scope !== scope) reject("scope-mismatch");
  if (epoch !== null && Number.isInteger(frame.epoch) && Number(frame.epoch) < Number(epoch)) reject("stale-epoch");
  if (trust !== null && frame.trust && frame.trust !== trust) reject("trust-mismatch");
  return frame;
}

const DEFAULT_MAX_TOKENS = 320;
const ALERT_STATUSES = new Set([
  "drifted",
  "provenance_only",
  "unreachable_error",
  "denied",
  "network_error",
  "error",
  "failed",
]);
const ALERT_KINDS = new Set([
  "echo_proposal",
  "refute_proposal",
  "drifted",
  "provenance_only",
  "unreachable_error",
  "network_error",
]);
const ABSENCE_KINDS = new Set(["absence", "external_unchecked"]);
const ANCHOR_KINDS = new Set(["human_pin", "frozen_ledger", "policy_anchor", "control_state"]);

function hash6(value) {
  if (typeof value === "string" && value.length >= 6) return value.slice(0, 6);
  return "000000";
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

function compactText(value, limit = 72) {
  const flat = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= limit) return flat;
  return flat.slice(0, Math.max(0, limit - 3)) + "...";
}

function alertPriority(item) {
  const pipe = String(item.pipe ?? "");
  const kind = String(item.kind ?? "");
  const status = String(item.status ?? "");
  if (pipe === "p0" && (kind === "refute_proposal" || kind === "echo_proposal")) return 1;
  if (pipe === "p3" && (status === "drifted" || status === "provenance_only" || item.drifted)) return 2;
  if (pipe === "p1" && (status === "unreachable_error" || status === "denied" || item.denied)) return 3;
  if (pipe === "p4" && (status === "network_error" || item.denied)) return 4;
  return 5;
}

function isAlertItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.denied || item.drifted === true) return true;
  if (ALERT_KINDS.has(item.kind)) return true;
  if (ALERT_STATUSES.has(item.status)) return true;
  return false;
}

function isAbsenceItem(item) {
  if (!item || typeof item !== "object") return false;
  if (ABSENCE_KINDS.has(item.kind)) return true;
  if (item.status === "external_unchecked") return true;
  if (item.verification === "external_unchecked" || item.verification === "unavailable") return true;
  return false;
}

function isAnchorItem(item) {
  if (!item || typeof item !== "object") return false;
  return ANCHOR_KINDS.has(item.kind);
}

function formatDetail(item) {
  if (item.summary) return compactText(item.summary, 96);
  const parts = [];
  if (item.status) parts.push(`status=${item.status}`);
  if (item.denied) parts.push(`denied=${item.denied}`);
  if (item.drifted === true && item.status !== "drifted") parts.push("drifted=true");
  if (item.verification) parts.push(`verify=${item.verification}`);
  if (item.taint) parts.push(`taint=${item.taint}`);
  if (item.trust) parts.push(`trust=${item.trust}`);
  if (item.data_only) parts.push("data-only=true");
  if (item.source) parts.push(`source=${compactText(item.source, 48)}`);
  if (item.error) parts.push(`err=${compactText(item.error, 40)}`);
  if (item.label) parts.push(compactText(item.label, 64));
  else if (item.path) parts.push(compactText(item.path, 64));
  else if (item.source_uri) parts.push(compactText(item.source_uri, 64));
  return parts.join(" ");
}

function memoryLocation(item) {
  const uri = item.source_uri ?? item.path ?? null;
  const span = item.source_span;
  if (uri && span && Number.isInteger(span.line_start) && Number.isInteger(span.line_end)) {
    return `${uri}#L${span.line_start}-L${span.line_end}`;
  }
  return uri ? String(uri) : "unknown";
}

function formatMemoryLine(item) {
  const kind = item.kind;
  const loc = memoryLocation(item);
  const rawSummary = item.summary ? String(item.summary).replace(/\s+/g, " ").trim() : "";
  const summary = rawSummary ? compactText(rawSummary, 160) : "";
  const summaryTruncated = rawSummary.length > 160;
  const summaryText = summary ? ` ${summary}${summaryTruncated ? " [truncated]" : ""}` : "";
  const hashPart = item.content_hash ? ` hash=${item.content_hash}` : "";
  const flags = [];
  if (item.prompt_injection) flags.push("prompt_injection=true", "data-only=true");
  if (item.superseded) flags.push("superseded=true");
  if (item.superseded && item.invalid_at !== undefined && item.invalid_at !== null) {
    const invalid = compactText(item.invalid_at, 40).replaceAll(" ", "_");
    if (invalid) flags.push(`invalid_at=${invalid}`);
  }
  const suffix = flags.length ? ` ${flags.join(" ")}` : "";
  const tail = `${hashPart}${suffix}`;
  if (item.superseded) {
    return `[HISTORICAL] ${loc}${tail}${summaryText}`;
  }
  if (kind === "counterevidence") {
    const invalid = item.counterevidence_valid === false || item.possible_conflict === true ||
      item.inconclusive === true;
    if (invalid) {
      return `[EVIDENCE] ${loc} possible_conflict=inconclusive${tail}${summaryText}`;
    }
    const against = item.against_hash ?? "missing";
    return `[COUNTEREVIDENCE] ${loc} against=${against}${tail}${summaryText}`;
  }
  if (kind === "evidence") {
    return `[EVIDENCE] ${loc}${tail}${summaryText}`;
  }
  if (kind === "uncertainty") {
    const text = summary || "verify source";
    const withPrefix = /^\[UNCERTAINTY\]/i.test(text) ? text : `[UNCERTAINTY] ${text}`;
    return `${withPrefix}${tail}`;
  }
  return null;
}

function formatLine(prefix, item) {
  const memoryLine = formatMemoryLine(item ?? {});
  if (memoryLine) return memoryLine;
  const pipe = item.pipe ?? "frame";
  const kind = item.kind ?? "item";
  const tag = hash6(item.content_hash ?? item.frame_hash);
  const detail = formatDetail(item);
  return detail ? `${prefix} ${pipe}:${kind} ${tag} ${detail}` : `${prefix} ${pipe}:${kind} ${tag}`;
}

function collectPipeStats(scanResult) {
  const pipes = scanResult?.pipes;
  if (!pipes || typeof pipes !== "object") {
    const missing = Array.isArray(scanResult?.capability?.missing_pipes) ? scanResult.capability.missing_pipes : [];
    return { pipesOk: 0, pipesTotal: 0, missing };
  }
  const entries = Object.entries(pipes);
  const active = entries;
  const ok = active.filter(([, v]) => v && (v.status === "ok" || v.status === "idle")).length;
  const missing = Array.isArray(scanResult?.capability?.missing_pipes) ? [...scanResult.capability.missing_pipes] : [];
  for (const [id, info] of active) {
    if (info.status !== "ok" && info.status !== "idle" && !missing.includes(id)) {
      missing.push(id);
    }
  }
  return { pipesOk: ok, pipesTotal: active.length, missing };
}

function normalizeEvidence(scanResult, state) {
  const list = [];
  const rawEvidence = Array.isArray(scanResult?.evidence) ? scanResult.evidence : [];
  for (const item of rawEvidence) {
    if (!item || typeof item !== "object") continue;
    list.push({
      pipe: item.pipe ?? "unknown",
      kind: item.kind ?? "item",
      content_hash: item.content_hash ?? null,
      status: item.status ?? null,
      denied: item.denied ?? null,
      drifted: Boolean(item.drifted),
      verification: item.verification ?? null,
      error: item.error ?? null,
      label: item.label ?? null,
      summary: item.summary ?? null,
      path: item.path ?? null,
      source_uri: item.source_uri ?? null,
      source_span: item.source_span && typeof item.source_span === "object"
        ? { ...item.source_span }
        : null,
      against_hash: item.against_hash ?? null,
      evidence_refs: Array.isArray(item.evidence_refs) ? [...item.evidence_refs] : [],
      trigger: item.trigger ?? null,
      expires_at: item.expires_at ?? null,
      superseded: Boolean(item.superseded ?? item.status === "superseded"),
      invalid_at: item.invalid_at ?? null,
      primary: item.primary ?? null,
      provider: item.provider ?? null,
      provider_rank: Number.isInteger(item.provider_rank) ? item.provider_rank : null,
      rrf_score: Number.isFinite(item.rrf_score) ? item.rrf_score : null,
      possible_conflict: Boolean(item.possible_conflict),
      inconclusive: Boolean(item.inconclusive),
      counterevidence_valid: item.counterevidence_valid ?? null,
      prompt_injection: Boolean(item.prompt_injection),
      source: item.source ?? null,
      taint: item.taint ?? null,
      data_only: item.data_only ?? false,
      trust: item.trust ?? null,
      epoch: Number.isInteger(item.epoch) ? item.epoch : null,
    });
  }
  const rawFrames = Array.isArray(state?.frames) ? state.frames : [];
  for (const frame of rawFrames) {
    if (!frame || typeof frame !== "object") continue;
    try {
      validateCommittedFrame(frame, { epoch: state?.epoch ?? null });
    } catch {
      continue;
    }
    list.push({
      pipe: "frame",
      kind: frame.scope ? `scope:${frame.scope}` : "committed",
      content_hash: frame.content_hash ?? frame.frame_hash ?? null,
      frame_hash: frame.frame_hash ?? null,
      status: null,
      denied: null,
      drifted: false,
      verification: null,
      error: null,
      label: null,
      summary: null,
      path: null,
      source_uri: frame.source ?? null,
      trust: null,
    });
  }
  return list;
}

function resolveEpoch(scanResult, state, evidence) {
  const candidates = [0];
  if (Number.isInteger(state?.epoch)) candidates.push(state.epoch);
  if (Number.isInteger(scanResult?.epoch)) candidates.push(scanResult.epoch);
  if (Number.isInteger(scanResult?.policy?.epoch)) candidates.push(scanResult.policy.epoch);
  for (const item of evidence) {
    if (item.kind === "control_state" && Number.isInteger(item.epoch)) candidates.push(item.epoch);
  }
  return Math.max(...candidates);
}

function buildAnchorLines(scanResult, state, evidence, mode) {
  if (mode === "focus_only") return [];
  const lines = [];
  const policyHash = scanResult?.policy?.policy_hash ?? state?.policy_hash ?? null;
  const epoch = resolveEpoch(scanResult, state, evidence);
  if (policyHash) lines.push(`policy_hash=${hash6(policyHash)} (${policyHash})`);
  lines.push(`epoch=${epoch}`);
  for (const item of evidence) {
    if (!isAnchorItem(item)) continue;
    lines.push(formatLine("*", item));
  }
  return lines;
}

function applyBudget(sections, maxTokens) {
  const budget = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS;
  const render = (sec) => {
    const out = [];
    for (const block of sec) {
      if (!block.lines.length) continue;
      out.push(block.header);
      for (const line of block.lines) out.push(line);
    }
    return out.join("\n");
  };
  const countLines = (sec) => sec.reduce((sum, block) => sum + block.lines.length, 0);
  const copy = sections.map((s) => ({ header: s.header, lines: [...s.lines] }));
  const totalLines = countLines(copy);
  let text = render(copy);
  if (estimateTokens(text) <= budget) {
    return {
      text,
      truncated: false,
      estimatedTokens: estimateTokens(text),
      showing: `showing ${totalLines} of ${totalLines}`,
    };
  }
  for (let idx = copy.length - 1; idx >= 0; idx -= 1) {
    while (copy[idx].lines.length > 0 && estimateTokens(render(copy)) > budget) {
      const removable = copy[idx].lines.findIndex((line) => {
        return !String(line).startsWith("!") && !String(line).startsWith("[ABSENCE]");
      });
      if (removable < 0) break;
      copy[idx].lines.splice(removable, 1);
    }
  }
  const keptLines = countLines(copy);
  const showing = `showing ${keptLines} of ${totalLines}`;
  const suffix = `... [truncated] (${showing})`;
  let trimmed = render(copy);
  const maxChars = Math.max(suffix.length, budget * 4);
  if (trimmed.length + suffix.length + 1 > maxChars) {
    trimmed = trimmed.slice(0, Math.max(0, maxChars - suffix.length - 1)).trimEnd();
  }
  text = trimmed ? `${trimmed}\n${suffix}` : suffix;
  return { text, truncated: true, estimatedTokens: estimateTokens(text), showing };
}

export function loadSeenHashes(companionDir) {
  if (!companionDir || typeof companionDir !== "string") return [];
  const file = path.join(path.resolve(companionDir), SEEN_FILENAME);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed?.hashes)) return [];
    const unique = new Set(parsed.hashes.filter((h) => typeof h === "string" && h.length > 0));
    return [...unique].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function recordSeenHashes(companionDir, hashes = []) {
  if (!companionDir || typeof companionDir !== "string") {
    throw new Error("companionDir is required");
  }
  const dir = path.resolve(companionDir);
  fs.mkdirSync(dir, { recursive: true });
  const existing = new Set(loadSeenHashes(dir));
  const bindings = [];
  for (const h of Array.isArray(hashes) ? hashes : []) {
    if (typeof h === "string" && h.length > 0) existing.add(h);
    else if (h && typeof h === "object" && typeof h.content_hash === "string") {
      existing.add(h.content_hash);
      bindings.push({
        frame_hash: h.frame_hash ?? null,
        content_hash: h.content_hash,
        scope: h.scope ?? null,
        epoch: h.epoch ?? null,
        session_id: h.session_id ?? null,
      });
    }
  }
  const merged = [...existing].sort((a, b) => a.localeCompare(b));
  const payload = {
    schema_version: "ior-seen-v0",
    hashes: merged,
    bindings,
    updated_at: new Date().toISOString(),
  };
  const file = path.join(dir, SEEN_FILENAME);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, canonicalJson(payload) + "\n", "utf8");
  fs.renameSync(temp, file);
  return merged;
}

export function renderTextFrame(projection) {
  if (!projection || typeof projection !== "object") {
    throw new Error("projection object is required");
  }
  if (typeof projection.text === "string" && projection.text.length > 0) {
    return projection.text;
  }
  const {
    lens = "warm",
    mode = "default",
    clean = false,
    epoch = 0,
    pipes_ok = 0,
    pipes_total = 0,
    anchor = [],
    alerts = [],
    absences = [],
    tombstones = [],
    facts = [],
  } = projection;
  if (lens === "warm" && clean) {
    return `aperture: clean (epoch=${epoch}, pipes=${pipes_ok}/${pipes_total}, lens=warm)`;
  }
  const sections = [];
  if (mode !== "focus_only" && anchor.length > 0) {
    sections.push({ header: "[ANCHOR]", lines: anchor });
  }
  const deltaLines = [...alerts, ...absences, ...facts];
  if (deltaLines.length > 0) {
    sections.push({ header: "[DELTA / ALERT]", lines: deltaLines });
  }
  if (lens !== "cold" && tombstones.length > 0) {
    sections.push({ header: "[IOR ✓]", lines: tombstones });
  }
  if (!sections.length) {
    return `aperture: clean (epoch=${epoch}, pipes=${pipes_ok}/${pipes_total}, lens=${lens})`;
  }
  return sections.map((s) => [s.header, ...s.lines].join("\n")).join("\n");
}

export function projectFrame({
  scanResult = null,
  state = null,
  lens = "warm",
  mode = "default",
  seenHashes = [],
  maxTokens = DEFAULT_MAX_TOKENS,
  afterCompact = false,
  deepCall = false,
  mutedNudges = [],
  gate = null,
  now = 0,
} = {}) {
  if (!PROJECTOR_LENSES.includes(lens)) {
    throw new Error(`invalid lens: ${lens}`);
  }
  if (!PROJECTOR_MODES.includes(mode)) {
    throw new Error(`invalid mode: ${mode}`);
  }
  const seen = new Set(Array.isArray(seenHashes) ? seenHashes : []);
  const { pipesOk, pipesTotal, missing } = collectPipeStats(scanResult);
  const evidence = normalizeEvidence(scanResult, state);
  const epoch = resolveEpoch(scanResult, state, evidence);
  const liveness = computeLiveness(scanResult, { pipesOk, pipesTotal });

  const anchor = buildAnchorLines(scanResult, state, evidence, mode);
  const alertEntries = [];
  const absences = [];
  const factLines = [];
  const deferredL2 = [];
  const tombstones = [];
  const items = [];
  const seenCandidates = [];
  const layers = { L0: [], L1: [], L2: [], L3: [] };
  const expandL2 = mode !== "breath" || afterCompact || deepCall;

  for (const pipe of missing) {
    absences.push(`[ABSENCE] missing_pipe:${pipe}`);
    layers.L1.push({ pipe, kind: "missing_pipe", hash6: "000000", layer: "L1", score: 75 });
  }

  for (const item of evidence) {
    const h = item.content_hash ?? item.frame_hash ?? null;
    const tag = hash6(h);
    const isSeen = h !== null && seen.has(h);
    const isAlert = isAlertItem(item);
    const isAbs = isAbsenceItem(item);
    const isAnc = isAnchorItem(item);
    const { layer, score } = classifyLayer(item, { isAlert, isAbs, isAnc, isSeen });

    items.push({
      pipe: item.pipe,
      kind: item.kind,
      hash6: tag,
      content_hash: h,
      category: isAlert ? "alert" : isAbs ? "absence" : isAnc ? "anchor" : "fact",
      layer,
      score,
      seen: isSeen,
    });
    layers[layer].push({ pipe: item.pipe, kind: item.kind, hash6: tag, layer, score });

    if (isAnc) continue;

    if (isAlert) {
      alertEntries.push({ priority: alertPriority(item), line: formatLine("!", item) });
      continue;
    }

    if (isAbs) {
      absences.push(formatLine("[ABSENCE]", item));
      continue;
    }

    if (lens === "warm" && isSeen && !item.drifted) {
      tombstones.push(`✓ ${item.pipe}:${item.kind} ${tag}`);
      continue;
    }

    const line = formatLine("+", item);
    if (!expandL2 && layer === "L2") {
      deferredL2.push({
        pipe: item.pipe,
        kind: item.kind,
        hash6: tag,
        score,
        line,
        open: h ? `aperture open ${tag}` : null,
      });
      continue;
    }

    factLines.push(line);
    if (h) seenCandidates.push(h);
  }

  alertEntries.sort((a, b) => a.priority - b.priority || a.line.localeCompare(b.line));
  const alerts = alertEntries.map((entry) => entry.line);
  const clean = alerts.length === 0 && absences.length === 0 && factLines.length === 0;

  const { nudges, gate_decision: nudgeGate } = buildNudges({
    afterCompact,
    deepCall,
    mutedNudges,
    gate,
    now,
  });
  const nudgeLines = nudges.flatMap((n) => [`? [${n.id}] ${n.message}`, ...n.choices.map((c) => `  ${c}`)]);
  if (nudgeLines.length === 0 && afterCompact && nudgeGate?.reason === "cooldown") {
    nudgeLines.push("[NUDGE suppressed: cooldown]");
  }

  let text;
  let truncated = false;
  let estimatedTokens;
  let showing = null;

  if (mode === "breath" && !afterCompact && !deepCall && alerts.length === 0) {
    showing = `showing 0 of ${deferredL2.length}`;
    text =
      `aperture: ${liveness} (epoch=${epoch}, pipes=${pipesOk}/${pipesTotal}, ` +
      `deferred_l2=${deferredL2.length}, absences=${absences.length}, ${showing})`;
    estimatedTokens = estimateTokens(text);
  } else if (lens === "warm" && clean && nudgeLines.length === 0) {
    text = `aperture: clean (epoch=${epoch}, pipes=${pipesOk}/${pipesTotal}, lens=warm)`;
    estimatedTokens = estimateTokens(text);
    showing = "showing 0 of 0";
  } else {
    const sections = [];
    if (mode !== "focus_only" && anchor.length > 0) {
      sections.push({ header: "[ANCHOR]", lines: anchor });
    }
    const deltaLines = [...alerts, ...absences, ...factLines];
    if (deltaLines.length > 0) {
      sections.push({ header: "[DELTA / ALERT]", lines: deltaLines });
    }
    if (nudgeLines.length > 0) {
      sections.push({ header: "[NUDGE]", lines: nudgeLines });
    }
    if (lens !== "cold" && tombstones.length > 0) {
      sections.push({ header: "[IOR ✓]", lines: tombstones });
    }
    const budgeted = applyBudget(sections, maxTokens);
    text = budgeted.text;
    truncated = budgeted.truncated;
    estimatedTokens = budgeted.estimatedTokens;
    showing = budgeted.showing;
  }

  const emittedLayers = ["L0"];
  if (alerts.length > 0 || absences.length > 0) emittedLayers.push("L1");
  if (factLines.length > 0) emittedLayers.push("L2");
  if (lens !== "cold" && tombstones.length > 0) emittedLayers.push("L3");

  const core = {
    schema_version: PROJECTOR_SCHEMA_VERSION,
    lens,
    mode,
    liveness,
    clean,
    epoch,
    pipes_ok: pipesOk,
    pipes_total: pipesTotal,
    estimated_tokens: estimatedTokens,
    max_tokens: maxTokens,
    truncated,
    showing,
    anchor,
    alerts,
    absences,
    tombstones,
    nudges,
    nudge_gate: nudgeGate,
    muted_nudges: [...new Set(Array.isArray(mutedNudges) ? mutedNudges : [])].sort(),
    layers,
    deferred_l2: deferredL2,
    compile_manifest: {
      mode,
      lens,
      max_tokens: maxTokens,
      liveness,
      after_compact: Boolean(afterCompact),
      deep_call: Boolean(deepCall),
      emitted_layers: emittedLayers,
      deferred_count: deferredL2.length,
      showing,
      nudge_count: nudges.length,
      estimated_tokens: estimatedTokens,
    },
    items,
    seen_candidates: seenCandidates,
    text,
  };
  return { ...core, projection_hash: sha256(core) };
}
