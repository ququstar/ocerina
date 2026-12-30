import { canonicalJson, sha256 } from "./contracts.mjs";

export const FRAME_MODES = Object.freeze(["focus_only", "focus_with_halo", "survey", "audit"]);
export const REPRESENTATIONS = Object.freeze(["hot", "dim", "ptr"]);

function packet(raw) {
  if (!raw?.id || !raw?.representation) throw new Error("frame packet requires id and representation");
  if (!REPRESENTATIONS.includes(raw.representation)) throw new Error(`invalid representation: ${raw.representation}`);
  return { blocked: false, ...raw };
}

function frameBase({ packets = [], sourceRefs = [], metadata = {}, structured = true } = {}) {
  const normalized = packets.map(packet);
  return {
    schema_version: "frame-v0",
    source_refs: [...sourceRefs],
    packets: normalized,
    metadata: { position_strategy: { name: "static-prefix-dynamic-tail", observable_hypothesis: true }, ...metadata },
    structured,
  };
}
function verifyFrame(frame) {
  if (!frame?.frame_hash || !frame.frame_kind || !Array.isArray(frame.packets)) throw new Error("invalid frame");
  const base = frameBase({
    packets: frame.packets,
    sourceRefs: frame.source_refs,
    metadata: frame.metadata,
    structured: frame.structured,
  });
  if (sha256(base) !== frame.frame_hash) throw new Error("frame hash mismatch");
  return frame;
}

export function proposalFrame(input = {}) {
  const base = frameBase(input);
  return { ...base, frame_kind: "proposal", status: "proposal", frame_hash: sha256(base) };
}

export function commitFrame(proposal) {
  if (proposal?.frame_kind !== "proposal" || proposal?.status !== "proposal")
    throw new Error("only a proposal frame can be committed");
  verifyFrame(proposal);
  const visible = proposal.packets.filter((item) => !item.blocked);
  const blockedRefs = new Set(proposal.packets.filter((item) => item.blocked).map((item) => item.evidence_ref));
  const base = frameBase({
    packets: visible,
    sourceRefs: proposal.source_refs.filter((ref) => !blockedRefs.has(ref)),
    metadata: { ...proposal.metadata, proposal_frame_hash: proposal.frame_hash },
    structured: proposal.structured,
  });
  return { ...base, frame_kind: "committed", status: "committed", frame_hash: sha256(base) };
}

function visiblePackets(frame, mode) {
  if (!FRAME_MODES.includes(mode)) throw new Error(`invalid frame mode: ${mode}`);
  const visible = frame.packets.filter((item) => !item.blocked);
  if (mode === "focus_only") return visible.filter((item) => item.representation === "hot");
  if (mode === "focus_with_halo")
    return visible.filter((item) => item.representation === "hot" || item.representation === "dim");
  return visible;
}

export function projectFrame(frame, { mode = "focus_only", format = "json", structured = frame.structured } = {}) {
  verifyFrame(frame);
  const packets = visiblePackets(frame, mode);
  const degraded = structured === false;
  const projection = {
    frame_hash: frame.frame_hash,
    frame_kind: frame.frame_kind,
    mode,
    source_refs: frame.source_refs,
    packets,
    metadata: { ...frame.metadata, structured_support: structured === false ? "unsupported" : "available" },
    degraded,
    fallback: degraded ? "natural-language" : null,
  };
  if (format === "json") return projection;
  if (format !== "natural") throw new Error(`invalid projection format: ${format}`);
  const lines = [`frame ${frame.frame_hash} ${frame.frame_kind} mode=${mode}`];
  for (const item of packets) {
    const taint = item.taint ?? "unmarked";
    const trust = item.trust_ring ?? "unknown";
    lines.push(
      `[${item.representation}] [taint=${taint} trust=${trust}] ${item.id} data: ${
        typeof item.text === "string" ? item.text : canonicalJson(item.content ?? item)
      }`,
    );
  }
  if (degraded) lines.push("degraded: structured frame unsupported, using natural-language projection");
  return lines.join("\n");
}

export function rejectFrame(
  frame,
  { actor = "agent", reason = "agent rejected frame", at = "2030-01-01T00:00:00.000Z" } = {},
) {
  return { action: "reject", frame_hash: frame.frame_hash, actor, reason, at, original_evidence_unchanged: true };
}
export function requestOriginal(frame, ref) {
  verifyFrame(frame);
  const found = frame.packets.find((item) => item.id === ref || item.evidence_ref === ref);
  if (found?.blocked || (frame.source_refs.includes(ref) && !found))
    return { action: "request_original", frame_hash: frame.frame_hash, ref, found: null, blocked: true };
  return { action: "request_original", frame_hash: frame.frame_hash, ref, found: found ? { ...found } : null };
}
export function runAgentCommand(command, { frameHash = null, actor = "agent" } = {}) {
  if (typeof command !== "string" || command.length === 0) throw new Error("command must be a non-empty string");
  return { action: "run_command", command, actor, frame_hash: frameHash, executed: false, status: "agent-owned" };
}
export function proposePin(ref, { frameHash = null, actor = "agent", reason = "" } = {}) {
  return { action: "pin_proposal", ref, frame_hash: frameHash, actor, reason, proposal_only: true };
}
