import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256 } from "./contracts.mjs";
import { withFileLock } from "./file-lock.mjs";

export const HOOK_SCHEMA_VERSION = "aperture-ingest-hook-v0";
const KNOWN_ENVELOPES = new Set(["session_start", "pre_compact", "SessionStart", "PreCompact"]);

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ""), "utf8");
}

function hashBytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function textWithoutBom(value) {
  return asBuffer(value)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
}

function normalize(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function stripPromptWrappers(value, envelope) {
  if (!KNOWN_ENVELOPES.has(String(envelope ?? "")) || typeof value !== "string") return value;
  return value
    .replace(/^\s*(?:<\|?(?:system|user|assistant)\|?>|\[(?:system|user|assistant)\])\s*/i, "")
    .replace(/\s*(?:<\|end\|>|\[\/\w+\])\s*$/i, "");
}

function collectToolCalls(parsed) {
  const calls = [];
  if (Array.isArray(parsed?.toolCalls)) calls.push(...parsed.toolCalls);
  if (Array.isArray(parsed?.tool_calls)) calls.push(...parsed.tool_calls);
  for (const message of Array.isArray(parsed?.messages) ? parsed.messages : []) {
    if (Array.isArray(message?.tool_calls)) calls.push(...message.tool_calls);
    if (Array.isArray(message?.toolCalls)) calls.push(...message.toolCalls);
  }
  return {
    attempted: calls.length,
    returned: calls.filter((call) => call?.status === "returned" || call?.returned === true).length,
    failed: calls.filter((call) => call?.status === "failed" || call?.failed === true).length,
    unknown: calls.filter((call) => {
      return (
        call?.status !== "returned" && call?.status !== "failed" && call?.returned !== true && call?.failed !== true
      );
    }).length,
  };
}

export function ingestRecord(raw, { line = 1, sessionId = null, timeoutMs = 250 } = {}) {
  const bytes = asBuffer(raw);
  const rawText = bytes.toString("utf8");
  const rawHash = hashBytes(bytes);
  let parsed;
  try {
    parsed = JSON.parse(textWithoutBom(bytes));
  } catch {
    return {
      schema_version: HOOK_SCHEMA_VERSION,
      session_id: sessionId,
      segment_id: `${sessionId ?? "unknown"}:${line}`,
      line,
      raw_bytes_length: bytes.length,
      raw_hash_input: "stdin-line-bytes-including-bom-excluding-jsonl-delimiter",
      raw_hash: rawHash,
      normalized_hash: sha256(textWithoutBom(bytes)),
      status: "failed",
      reason: "invalid-json",
      error: "invalid_json",
      toolCalls: { attempted: 0, returned: 0, failed: 0, unknown: 0 },
    };
  }
  const sid = sessionId ?? parsed.session_id ?? parsed.sessionId ?? "unknown";
  const envelope = parsed.hook ?? parsed.hook_event_name ?? parsed.event ?? parsed.type ?? null;
  const original = parsed.original ?? parsed.prompt ?? parsed.content ?? parsed.message ?? parsed;
  const payload = parsed.summary ?? parsed.summary_text ?? original;
  const normalized = normalize(stripPromptWrappers(payload, envelope));
  const originalSize = Buffer.byteLength(typeof original === "string" ? original : canonicalJson(original), "utf8");
  const summarySize = Buffer.byteLength(
    typeof normalized === "string" ? normalized : canonicalJson(normalized),
    "utf8",
  );
  const hasSummary = parsed.summary !== undefined || parsed.summary_text !== undefined;
  const noNetSavings = parsed.no_net_savings === true || (hasSummary && summarySize > originalSize);
  const timedOut = timeoutMs < 1;
  return {
    schema_version: HOOK_SCHEMA_VERSION,
    session_id: sid,
    segment_id: `${sid}:${line}`,
    line,
    envelope,
    raw_bytes_length: bytes.length,
    raw_hash_input: "stdin-line-bytes-including-bom-excluding-jsonl-delimiter",
    raw_hash: rawHash,
    normalized_hash: sha256(normalized),
    normalized,
    summary: normalized,
    original_size: originalSize,
    summary_size: summarySize,
    status: timedOut ? "degraded" : noNetSavings ? "blocked" : "ok",
    reason: timedOut ? "timeout-degraded" : noNetSavings ? "no-net-savings" : null,
    timed_out: timedOut,
    toolCalls: collectToolCalls(parsed),
  };
}

export function nextSequenceMap(companionDir) {
  const maxBySession = new Map();
  if (!companionDir) return maxBySession;
  const file = path.join(path.resolve(companionDir), "ingest-hook.jsonl");
  if (!fs.existsSync(file)) return maxBySession;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)) {
    try {
      const rec = JSON.parse(raw);
      const seg = typeof rec?.segment_id === "string" ? rec.segment_id : null;
      const derivedSid = seg && /:\d+$/.test(seg) ? seg.replace(/:\d+$/, "") : null;
      const sid = rec?.session_id || derivedSid;
      if (!sid) continue;
      const match = seg ? seg.match(/:(\d+)$/) : null;
      const seq = match ? Number.parseInt(match[1], 10) : Number.isInteger(rec.line) ? rec.line : 0;
      if (seq > (maxBySession.get(sid) ?? 0)) maxBySession.set(sid, seq);
    } catch {
      // skip malformed historical lines
    }
  }
  return maxBySession;
}

export function ingestJsonl(input, options = {}) {
  const bytes = asBuffer(input);
  const seqMap = options.seqMap instanceof Map ? new Map(options.seqMap) : new Map();
  return bytes
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line, index) => {
      const rawBuf = Buffer.from(line, "utf8");
      let previewSid = options.sessionId ?? null;
      if (!previewSid) {
        try {
          const parsed = JSON.parse(textWithoutBom(rawBuf));
          previewSid = parsed?.session_id ?? parsed?.sessionId ?? "unknown";
        } catch {
          previewSid = "unknown";
        }
      }
      const nextSeq = seqMap.size > 0 || options.seqMap instanceof Map ? (seqMap.get(previewSid) ?? 0) + 1 : index + 1;
      seqMap.set(previewSid, nextSeq);
      return ingestRecord(rawBuf, { ...options, line: nextSeq });
    });
}

export function appendIngestLog(dir, records) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "ingest-hook.jsonl");
  fs.appendFileSync(file, records.map((record) => canonicalJson(record)).join("\n") + "\n", "utf8");
  return file;
}

function withIngestLock(dir, fn) {
  const lockFile = path.join(dir, "ingest-hook.lock");
  return withFileLock(lockFile, fn, {
    staleMs: 10000,
    maxWaitMs: 10000,
    pollMs: 5,
    timeoutError: () => new Error("ingest_lock_timeout"),
  });
}

export async function runIngestHook({
  input = process.stdin,
  output = process.stdout,
  timeoutMs = 250,
  companion = null,
} = {}) {
  let data = Buffer.alloc(0);
  for await (const chunk of input) data = Buffer.concat([data, asBuffer(chunk)]);
  const records = companion
    ? withIngestLock(companion, () => {
        const seqMap = nextSequenceMap(companion);
        const batch = ingestJsonl(data, { timeoutMs, seqMap });
        appendIngestLog(companion, batch);
        return batch;
      })
    : ingestJsonl(data, { timeoutMs });
  if (output) {
    for (const record of records) output.write(`${canonicalJson(record)}\n`);
  }
  return records;
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  runIngestHook().catch(() => {
    process.exitCode = 0;
  });
}
