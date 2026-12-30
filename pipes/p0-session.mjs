// P0 pipe: self-referential session round review producing gated Echo x Refute proposals.
// Consumes only host-exposed structured metadata; never reads hidden chain-of-thought.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../contracts.mjs";
import { TRUSTS, parseScope, trustMeetM1 } from "../m1-isolation.mjs";
import { hashItem, isoDate, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

export const ASSERTION_STATES = Object.freeze(["asserted", "supported", "refuted", "superseded", "stale"]);
export const REFUTE_VERDICTS = Object.freeze(["refuted", "possible_conflict", "inconclusive"]);
const SUFFICIENT_STRENGTHS = Object.freeze(["hard", "direct", "confirmed", "tested"]);
const LIVE_STATES = Object.freeze(["asserted", "supported"]);
const DEFAULT_MAX_PROPOSALS = 3;
const LONG_HISTORY_DEPTH = 12;
const REQUIRED_EVIDENCE_FIELDS = Object.freeze([
  "assertion_id",
  "against_hash",
  "evidence_refs",
  "source",
  "trust",
  "epoch",
  "reason",
]);

function recheckAssertion(raw, now) {
  if (!ASSERTION_STATES.includes(raw.status)) throw new Error(`invalid assertion status: ${raw.status}`);
  const notes = [];
  let eligible = raw.status === "asserted" || raw.status === "supported";
  const scope = raw.scope ?? "public";
  try {
    parseScope(scope);
  } catch {
    notes.push("scope-invalid");
    eligible = false;
  }
  const trust = raw.trust ?? "ring1_workspace";
  if (!TRUSTS.includes(trust)) {
    notes.push("trust-invalid");
    eligible = false;
  }
  if (!Number.isInteger(raw.epoch) || raw.epoch < 0) {
    notes.push("epoch-invalid");
    eligible = false;
  }
  if (raw.revoked === true) {
    notes.push("revoked");
    eligible = false;
  }
  let expiresAt = null;
  if (raw.expires_at !== undefined && raw.expires_at !== null) {
    try {
      expiresAt = isoDate(raw.expires_at);
      if (expiresAt.getTime() <= now.getTime()) {
        notes.push("expired");
        eligible = false;
      }
    } catch {
      notes.push("expires-at-invalid");
      eligible = false;
    }
  }
  const contentHash = raw.content_hash ?? (raw.content !== undefined ? sha256(raw.content) : null);
  if (raw.content !== undefined && raw.content_hash !== undefined && sha256(raw.content) !== raw.content_hash) {
    notes.push("hash-mismatch");
    eligible = false;
  }
  const anchor = raw.anchor === true || raw.priority === "high";
  return {
    kind: "assertion_review",
    id: String(raw.id ?? "unidentified"),
    status: eligible ? raw.status : raw.status === "asserted" || raw.status === "supported" ? "stale" : raw.status,
    live: eligible,
    anchor_eligible: eligible && anchor,
    scope,
    trust,
    epoch: Number.isInteger(raw.epoch) ? raw.epoch : null,
    expires_at: expiresAt ? expiresAt.toISOString() : null,
    content_hash: contentHash,
    notes,
  };
}

export function runP0Session(options = {}) {
  const input = options.input ?? {};
  const maxProposals =
    Number.isInteger(options.maxProposals) && options.maxProposals > 0 ? options.maxProposals : DEFAULT_MAX_PROPOSALS;
  const now = isoDate(options.now);
  const cooldown = new Set((Array.isArray(input.cooldown_ids) ? input.cooldown_ids : []).map(String));
  const assertions = (Array.isArray(input.assertions) ? input.assertions : []).map((a) => recheckAssertion(a, now));
  const byId = new Map(assertions.map((a) => [a.id, a]));
  const proposals = [];
  const seenHashes = new Set();

  const emit = (body) => {
    const proposal = { ...body };
    proposal.content_hash = sha256(proposal);
    proposal.proposal_id = `${proposal.kind}:${proposal.content_hash.slice(0, 16)}`;
    if (proposals.length >= maxProposals) return null;
    if (cooldown.has(proposal.proposal_id) || cooldown.has(proposal.content_hash)) return null;
    if (seenHashes.has(proposal.content_hash)) return null;
    seenHashes.add(proposal.content_hash);
    proposals.push(proposal);
    return proposal;
  };

  const focus = assertions.filter((a) => a.anchor_eligible);
  const echoReasons = [];
  if (input.compacted === true) echoReasons.push("compacted");
  if (Number.isInteger(input.history_depth) && input.history_depth >= LONG_HISTORY_DEPTH) {
    echoReasons.push("long_history");
  }
  if (focus.length > 0) echoReasons.push("active_anchor");
  if (echoReasons.length > 0) {
    emit({
      kind: "echo_proposal",
      reasons: echoReasons,
      round: input.round ?? null,
      epoch: Number.isInteger(input.epoch) ? input.epoch : 0,
      objective: input.task ?? null,
      focus: focus.slice(0, 3).map((a) => ({ id: a.id, content_hash: a.content_hash, trust: a.trust })),
      reassert_original_text: false,
    });
  }

  for (const evidence of Array.isArray(input.new_evidence) ? input.new_evidence : []) {
    const target = byId.get(String(evidence?.assertion_id ?? ""));
    let verdict = "inconclusive";
    let reason = "unspecified";
    if (!target) {
      reason = "unknown-assertion";
    } else if (evidence.against_hash && target.content_hash && evidence.against_hash !== target.content_hash) {
      reason = "hash-mismatch";
    } else if (!Number.isInteger(evidence.epoch) || (Number.isInteger(target.epoch) && evidence.epoch < target.epoch)) {
      reason = "stale-epoch";
    } else {
      const missing = REQUIRED_EVIDENCE_FIELDS.filter((key) => {
        const value = evidence[key];
        if (value === undefined || value === null || value === "") return true;
        if (key === "evidence_refs") return !Array.isArray(value) || value.length === 0;
        return false;
      });
      const weak = !SUFFICIENT_STRENGTHS.includes(evidence.strength ?? "hard");
      if (missing.length > 0 || weak) {
        verdict = "possible_conflict";
        reason = missing.length > 0 ? `incomplete:${missing.join(",")}` : "weak-conflict";
      } else if (!target.live) {
        verdict = "inconclusive";
        reason = "assertion-not-live";
      } else {
        verdict = "refuted";
        reason = "hard-conflict";
        target.status = "refuted";
        target.live = false;
        target.notes = [...target.notes, "refuted-by-evidence"];
        target.content_hash = sha256({ ...target, content_hash: undefined });
      }
    }
    const body = {
      kind: "refute_proposal",
      assertion_id: String(evidence?.assertion_id ?? "unknown"),
      verdict,
      reason,
      strength: evidence.strength ?? "hard",
      evidence_source: evidence.source ?? null,
      evidence_trust: evidence.trust ?? null,
      evidence_refs_count: Array.isArray(evidence.evidence_refs) ? evidence.evidence_refs.length : 0,
      against_hash: evidence.against_hash ?? null,
    };
    if (verdict === "refuted" && target) {
      body.trust_meet = trustMeetM1(target.trust, TRUSTS.includes(evidence.trust) ? evidence.trust : "ring2_external");
    }
    emit(body);
  }

  const items = [...assertions, ...proposals];
  const status = proposals.length > 0 ? "ok" : "idle";
  return pipeEnvelope({
    pipe: "p0",
    items,
    status,
    degraded: false,
    scope: input.scope ?? "public",
    trust: "ring0_local",
    sourceUri: options.sourceUri ?? `host://session/${input.session_id ?? "self"}`,
    now,
    ttlMs: options.ttlMs,
  });
}

export function parseP0Argv(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--input") options.inputFile = argv[++i];
    else if (flag === "--max-proposals") options.maxProposals = Number.parseInt(argv[++i], 10);
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  if (!options.inputFile) throw new Error("p0 requires --input <envelope.json>");
  const inputBytes = readBytesWithHashes(path.resolve(options.inputFile));
  options.input = JSON.parse(inputBytes.normalizedText);
  options.input.raw_hash = inputBytes.raw_hash;
  options.input.normalized_hash = inputBytes.normalized_hash;
  if (options.scope) options.input.scope = options.scope;
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(runP0Session(parseP0Argv(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
