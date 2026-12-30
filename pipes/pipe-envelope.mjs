// Shared deterministic output envelope for the M3 local pipes (schema m3-pipe-v0).
import fs from "node:fs";
import crypto from "node:crypto";
import { sha256 } from "../contracts.mjs";
import { TRUSTS, parseScope } from "../m1-isolation.mjs";

export const M3_PIPE_SCHEMA_VERSION = "m3-pipe-v0";
export const PIPE_STATUSES = Object.freeze(["ok", "degraded", "idle"]);
export const PIPE_IDS = Object.freeze(["p0", "p1", "p2", "p3", "p4", "p5"]);
export const DEFAULT_TTL_MS = 15 * 60 * 1000;

export function readBytesWithHashes(file) {
  const bytes = fs.readFileSync(file);
  const rawText = bytes.toString("utf8");
  const normalizedText = rawText.replace(/^\uFEFF/, "");
  return {
    bytes,
    rawText,
    normalizedText,
    raw_hash: crypto.createHash("sha256").update(bytes).digest("hex"),
    normalized_hash: sha256(normalizedText),
  };
}

export function hashItem(item) {
  const { content_hash: stale, ...rest } = item;
  const out = { ...rest };
  out.content_hash = sha256(out);
  return out;
}

export function isoDate(raw) {
  const value = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  if (Number.isNaN(value.getTime())) throw new Error("invalid timestamp");
  return value;
}

export function pipeEnvelope(raw = {}) {
  const pipe = String(raw.pipe ?? "");
  if (!PIPE_IDS.includes(pipe)) throw new Error(`unknown pipe id: ${pipe}`);
  const status = raw.status ?? "ok";
  if (!PIPE_STATUSES.includes(status)) throw new Error(`invalid pipe status: ${status}`);
  const scope = raw.scope ?? "public";
  parseScope(scope);
  const trust = raw.trust ?? "ring1_workspace";
  if (!TRUSTS.includes(trust)) throw new Error(`invalid trust ring: ${trust}`);
  const captured = isoDate(raw.now);
  const ttl = Number.isInteger(raw.ttlMs) && raw.ttlMs > 0 ? raw.ttlMs : DEFAULT_TTL_MS;
  const envelope = {
    schema_version: M3_PIPE_SCHEMA_VERSION,
    pipe,
    status,
    degraded: raw.degraded ?? status === "degraded",
    captured_at: captured.toISOString(),
    expires_at: new Date(captured.getTime() + ttl).toISOString(),
    scope,
    trust,
    source_uri: String(raw.sourceUri ?? `pipe://${pipe}/local`),
    items: Array.isArray(raw.items) ? raw.items : [],
  };
  envelope.content_hash = sha256(envelope);
  return envelope;
}
