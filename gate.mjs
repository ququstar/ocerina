import fs from "node:fs";
import path from "node:path";

export const TRUST_RINGS = Object.freeze(["ring0_local", "ring1_workspace", "ring2_external"]);
const ABSENCE = new Set([
  "external_retrieval_missing",
  "frozen_ledger_missing",
  "counterexample_missing",
  "source_reread_missing",
]);

export function trustMeet(...rings) {
  const values = rings.flat().map((ring) => TRUST_RINGS.indexOf(ring));
  if (values.some((value) => value < 0)) throw new Error("invalid trust ring");
  return TRUST_RINGS[Math.max(0, ...values)];
}

export function createGate({ epoch = 0, revoked = false, cooldown = 2, maxAbsence = 4 } = {}) {
  return { revocation_epoch: epoch, revoked, cooldown, max_absence: maxAbsence, last_nudge_at: -Infinity, nudges: 0 };
}

export function revoke(gate, reason = "revoked") {
  if (gate.revoked) return { ...gate };
  return { ...gate, revoked: true, revocation_epoch: gate.revocation_epoch + 1, revocation_reason: reason };
}

export function frameGateState(
  frame,
  gate,
  { now = 0, expired = false, frozen = false, stale = false, rings = [] } = {},
) {
  const frameEpoch = frame?.revocation_epoch ?? 0;
  const trust = trustMeet(rings.length ? rings : [frame?.trust_ring ?? "ring0_local"]);
  const reasons = [];
  if (gate.revoked || frameEpoch < gate.revocation_epoch) reasons.push("revoked_or_old_epoch");
  if (frozen) reasons.push("frozen");
  if (stale) reasons.push("stale");
  if (expired) reasons.push("expired");
  return {
    accepted: reasons.length === 0,
    status: reasons[0] ?? "active",
    trust_ring: trust,
    revocation_epoch: gate.revocation_epoch,
    reasons,
  };
}

export function sourceCheck(source) {
  if (typeof source !== "string" || !source.trim() || source.includes("\0") || source.startsWith("javascript:"))
    throw new Error("invalid source");
  return { valid: true, source };
}

export function pathRoundTrip(candidate, workspace = process.cwd()) {
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, candidate);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    return { valid: false, reason: "outside-workspace", input: candidate };
  return {
    valid: fs.existsSync(resolved),
    input: candidate,
    resolved,
    round_trip: path.relative(root, path.resolve(root, relative)) === relative,
  };
}

export function check(gate, { toolCalls = 0, action = false, now = 0, absences = [], evidence = [] } = {}) {
  if (!Number.isFinite(toolCalls) || toolCalls < 0 || toolCalls > 100000 || !Array.isArray(absences))
    throw new Error("invalid check input");
  const triggered = toolCalls > 0 || action === true;
  if (!triggered) return { triggered: false, nudged: false, reason: "idle", evidence: [], cooldown: false };
  const validAbsences = absences.filter((item) => ABSENCE.has(item));
  if (absences.length > gate.max_absence)
    return { triggered: true, nudged: false, reason: "throughput_guard", evidence: [], cooldown: false };
  if (now - gate.last_nudge_at < gate.cooldown)
    return { triggered: true, nudged: false, reason: "cooldown", evidence: validAbsences, cooldown: true };
  if (!validAbsences.length) return { triggered: true, nudged: false, reason: "no_absence", evidence, cooldown: false };
  gate.last_nudge_at = now;
  gate.nudges += 1;
  return { triggered: true, nudged: true, reason: "absence_detected", evidence: validAbsences, cooldown: false };
}
