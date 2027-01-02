import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "../contracts.mjs";
import { replay } from "../m1-5-companion.mjs";
import { readBoundedIngestSegments } from "../vault-discovery.mjs";
import { runP0Session } from "../pipes/p0-session.mjs";
import {
  discoverPluginManifests,
  isMemoryProbeManifest,
  memoryBackendFact,
  PluginLoader,
} from "../plugins.mjs";

export const AVAILABLE_COMPONENT = {
  id: "aperture",
  mode: "on-demand",
  commands: ["open --query <kw>", "check", "start --after-compact", "plugin list"],
  when_to_use:
    "Call only when context is needed after compaction, drift, or before a critical write. " +
    "It is not a per-turn check-in.",
  when_to_skip: "short single-file static sprints with a fast deterministic local check",
};

export function componentHintLine(liveness) {
  const degraded = liveness === "degraded" ? " · degraded: local open/check still available" : "";
  return "[COMPONENT] aperture on-demand: open --query <kw> (then open <id> --record-receipt if needed)" + degraded;
}

export function computeReceiptBackoff(summary) {
  const delivered = Number(summary?.delivered ?? 0);
  const opened = Number(summary?.opened ?? 0);
  const active = delivered >= 5 && opened === 0;
  return {
    active,
    reason: active ? "high-delivered-zero-opened" : "normal",
    delivered,
    opened,
    threshold: 5,
  };
}

export function readLatestScan(companionDir) {
  const logFile = path.join(companionDir, "companion.log.jsonl");
  if (!fs.existsSync(logFile)) return null;
  const lines = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const record = JSON.parse(lines[i]);
      if (record && record.operation === "scan") return record;
    } catch {
      // skip malformed log lines
    }
  }
  return null;
}

export function resolveFrameHash(companionDir, ref) {
  if (!ref || typeof ref !== "string") throw new Error("frame hash is required");
  const projectionFile = path.join(companionDir, "projections.jsonl");
  if (fs.existsSync(projectionFile)) {
    for (const line of fs.readFileSync(projectionFile, "utf8").split(/\r?\n/).filter(Boolean)) {
      const record = JSON.parse(line);
      if (record.ref === ref) return { kind: "projection", projection: record.projection };
      if (record.segment_id === ref) return { kind: "segment", segment: record };
    }
  }
  const bounded = readBoundedIngestSegments(companionDir).segments;
  if (bounded.length) {
    let match = null;
    for (const record of bounded) {
      if (record.segment_id === ref) {
        match = record;
      } else if (!match && (record.raw_hash === ref || record.normalized_hash === ref)) {
        match = record;
      }
    }
    if (match) return { kind: "segment", segment: match };
  }
  const framesFile = path.join(companionDir, "frames.jsonl");
  if (fs.existsSync(framesFile)) {
    const lines = fs.readFileSync(framesFile, "utf8").split(/\r?\n/).filter(Boolean);
    const exact = [];
    const prefix = [];
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.frame_hash === ref) exact.push(frame.frame_hash);
      else if (typeof frame.frame_hash === "string" && frame.frame_hash.startsWith(ref)) {
        prefix.push(frame.frame_hash);
      }
    }
    if (exact.length > 0) return { kind: "frame", frameHash: exact[0] };
    const unique = [...new Set(prefix)];
    if (unique.length === 1) return { kind: "frame", frameHash: unique[0] };
    if (unique.length > 1) throw new Error(`ambiguous frame hash prefix: ${ref}`);
  }
  const latestScan = readLatestScan(companionDir);
  const evidence = Array.isArray(latestScan?.evidence) ? latestScan.evidence : [];
  const evExact = evidence.filter((item) => item.content_hash === ref);
  if (evExact.length > 0) return { kind: "evidence", item: evExact[0] };
  const evPrefix = evidence.filter(
    (item) => typeof item.content_hash === "string" && item.content_hash.startsWith(ref),
  );
  const uniqueHashes = [...new Set(evPrefix.map((item) => item.content_hash))];
  if (uniqueHashes.length === 1) return { kind: "evidence", item: evPrefix[0] };
  if (uniqueHashes.length > 1) throw new Error(`ambiguous evidence hash prefix: ${ref}`);
  throw new Error("frame or evidence not found");
}

export function mergeCapability(scanCap, commitCap) {
  const missing = [...new Set([...(scanCap?.missing_pipes ?? []), ...(commitCap?.missing_pipes ?? [])])];
  const gitOk = (scanCap?.git ?? "available") === "available" && (commitCap?.git ?? "available") === "available";
  const degraded = Boolean(scanCap?.degraded) || Boolean(commitCap?.degraded) || missing.length > 0 || !gitOk;
  return {
    capability: degraded ? "degraded" : "full",
    degraded,
    git: gitOk ? "available" : "unavailable",
    missing_pipes: missing,
  };
}

export function readUnifiedCapability(companion, commitCap = null) {
  const latestScan = readLatestScan(companion) ?? {};
  const hasScan = Boolean(latestScan.operation === "scan");
  const vaultReplay = fs.existsSync(companion) ? replay({ companion }) : null;
  const vaultConsistent = vaultReplay ? Boolean(vaultReplay.git_consistent) : false;
  const scanCap = latestScan.capability ?? { capability: "unknown", degraded: true, missing_pipes: [] };
  const merged = mergeCapability(scanCap, commitCap);
  if (vaultReplay && !vaultConsistent && !merged.missing_pipes.includes("companion_ledger_uncommitted_or_invalid")) {
    merged.missing_pipes.push("companion_ledger_uncommitted_or_invalid");
    merged.degraded = true;
    merged.capability = "degraded";
  }
  const liveness =
    !fs.existsSync(companion) || (!hasScan && !vaultReplay) ? "dead" : merged.degraded ? "degraded" : "alive";
  return { latestScan, vaultReplay, vaultConsistent, capability: merged, liveness };
}

export function markerPathForSession(companion, session) {
  if (!session) return path.join(companion, "start.last");
  const safe = String(session)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 48);
  return path.join(companion, `start.${safe || "default"}.last`);
}

export function dedupeSegments(records) {
  const out = [];
  const indexById = new Map();
  for (const record of records) {
    const id = record?.segment_id;
    if (typeof id !== "string" || !id) {
      out.push(record);
      continue;
    }
    if (indexById.has(id)) out[indexById.get(id)] = record;
    else {
      indexById.set(id, out.length);
      out.push(record);
    }
  }
  return out;
}

export function compactSegmentRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  const out = { ...record };
  if (
    out.summary !== undefined &&
    out.normalized !== undefined &&
    canonicalJson(out.summary) === canonicalJson(out.normalized)
  ) {
    delete out.summary;
  }
  return out;
}

export function readIngestSegments(companion) {
  return readBoundedIngestSegments(companion).segments;
}

export function readWatchDeltas(companion) {
  const file = path.join(companion, "watch-journal.jsonl");
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const marker = path.join(companion, "watch.start-journal.last");
  const prior = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8").trim()) || 0 : 0;
  const records = lines.slice(prior).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
  fs.writeFileSync(marker, String(lines.length) + "\n", "utf8");
  return records;
}

export function watchDeltaLine(delta) {
  const files = [...(delta.changed_files ?? []), ...(delta.removed_files ?? [])];
  const plugins = (delta.plugin_deltas ?? []).map((item) => item.plugin);
  return "[WATCH] changed_files=" + (files.join(",") || "none") +
    " plugin_deltas=" + (plugins.join(",") || "none");
}

export function buildP0LocalFallback(
  segments,
  { session = null, afterCompact = false, deepCall = false, mode = "default", epoch = 0 } = {},
) {
  const okSegments = segments.filter((record) => record && record.status === "ok" && record.segment_id);
  if (!okSegments.length) return { mode: "missing", evidence: [] };
  if (mode === "breath" && !afterCompact && !deepCall) {
    return { mode: "local-segments-fallback", evidence: [] };
  }
  const assertions = okSegments.slice(-8).map((record) => ({
    id: record.segment_id,
    status: "asserted",
    scope: "public",
    trust: "ring1_workspace",
    epoch,
    content_hash: record.normalized_hash ?? record.raw_hash ?? null,
    anchor: true,
  }));
  const env = runP0Session({
    input: {
      session_id: session ?? okSegments[okSegments.length - 1].session_id ?? "local",
      compacted: Boolean(afterCompact),
      epoch,
      assertions,
    },
  });
  const proposals = (Array.isArray(env.items) ? env.items : [])
    .filter((item) => item.kind === "echo_proposal" || item.kind === "refute_proposal")
    .map((item) => ({
      pipe: "p0",
      kind: item.kind,
      content_hash: item.content_hash,
      status: "degraded",
      trust: "ring1_workspace",
      source: "local-segments-fallback",
      summary:
        `p0 fallback (${(item.reasons ?? []).join(",") || "local"}): ` +
        `${okSegments.length} ok segment(s), focus=${(item.focus ?? []).map((f) => f.id).join(",")}`,
    }));
  return { mode: "local-segments-fallback", evidence: proposals };
}

export function defaultDisabledForScan(opts, hasPolicy) {
  const disabled = [...(opts.disablePipe ?? [])];
  if (hasPolicy) return disabled;
  if (!opts.p0Input && !disabled.includes("p0")) disabled.push("p0");
  if (!opts.p2Archives?.length && !disabled.includes("p2")) disabled.push("p2");
  if (!opts.p4SharedDir && !opts.p4Roster && !disabled.includes("p4")) disabled.push("p4");
  return disabled;
}

export async function runAutoPlugins({ business, companion, session = null, epoch = 0, budgetMs = 2000 } = {}) {
  const records = discoverPluginManifests({ businessDir: business, companionDir: companion });
  const loader = new PluginLoader({ companionDir: companion });
  const evidence = [];
  try {
    for (const record of records) {
      if (record.error || !record.manifest) continue;
      const manifest = record.manifest;
      if (isMemoryProbeManifest(manifest)) continue;
      const request = {
        business_dir: business,
        session_id: session ?? "start",
        since_epoch: epoch,
        budget_ms: budgetMs,
        scope: manifest.scope ?? "scope:session",
      };
      let result;
      try {
        result = await loader.invoke(manifest, request);
      } catch (error) {
        if (manifest.side_effect === "none" && manifest.transport.kind !== "local-http") continue;
        result = {
          packets: [{ kind: "absence", status: "degraded", message: "[ABSENCE] degraded", reason: error.message }],
          proposals: [],
        };
      }
      for (const packet of result.packets ?? []) {
        evidence.push({
          ...packet,
          pipe: `plugin:${manifest.id}`,
          kind: packet.kind ?? "plugin_packet",
          content_hash: packet.content_hash ?? sha256(packet),
          summary: packet.summary ?? packet.message ?? null,
          source: manifest.id,
        });
      }
      for (const proposal of result.proposals ?? []) {
        evidence.push({
          ...proposal,
          pipe: `advisor:${manifest.id}`,
          kind: proposal.kind ?? proposal.type ?? "nudge",
          content_hash: proposal.content_hash ?? sha256(proposal),
          summary: proposal.summary ?? proposal.message ?? null,
          source: manifest.id,
        });
      }
    }
  } finally {
    loader.close();
  }
  return evidence;
}

export function p0SessionFact(mode, segments, extra = {}) {
  const okSegments = segments.filter((record) => record && record.status === "ok");
  const blockedSegments = segments.filter((record) => record && record.status === "blocked");
  return {
    mode,
    segments: segments.length,
    ok_segments: okSegments.length,
    blocked_segments: blockedSegments.length,
    ...extra,
  };
}

export function readMemoryBackendFact(businessDir, companionDir, control) {
  const fact = memoryBackendFact({ businessDir, companionDir });
  const revoked = control?.revoked instanceof Set ? control.revoked : new Set(control?.revoked ?? []);
  for (const provider of fact.providers) {
    if (!revoked.has(provider.id)) continue;
    provider.approved = false;
    provider.status = "revoked";
  }
  const approved = fact.providers.filter((item) => item.approved).map((item) => item.id);
  fact.approved = approved;
  fact.approved_providers = approved;
  if (!approved.length && fact.providers.some((item) => item.status === "revoked")) fact.state = "revoked";
  return fact;
}
