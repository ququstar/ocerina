#!/usr/bin/env node
// Opt-in Opelia native hook canary. It handles only SessionStart and PreCompact.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const oc = path.join(root, "bin", "oc.mjs");
const timeoutMs = Number.parseInt(process.env.APERTURE_HOOK_TIMEOUT_MS ?? "8000", 10);

function parseArgs(argv) {
  const opts = { positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--business") opts.business = argv[++i];
    else if (arg === "--companion") opts.companion = argv[++i];
    else if (arg === "--session") opts.session = argv[++i];
    else if (!arg.startsWith("-")) opts.positionals.push(arg);
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}

function readInput() { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } }

function eventFrom(input, opts) {
  if (process.env.APERTURE_HOOK_EVENT) return process.env.APERTURE_HOOK_EVENT;
  const line = input.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  if (!line) return opts.positionals[0] ?? "";
  try { const record = JSON.parse(line); return record.hook ?? record.event ?? ""; } catch { return ""; }
}

function runOc(args, { input = "" } = {}) {
  const common = [];
  if (process.env.APERTURE_BUSINESS) common.push("--business", process.env.APERTURE_BUSINESS);
  if (process.env.APERTURE_COMPANION) common.push("--companion", process.env.APERTURE_COMPANION);
  if (process.env.APERTURE_SESSION) common.push("--session", process.env.APERTURE_SESSION);
  const out = execFileSync(process.execPath, [oc, ...args, ...common], {
    cwd: process.env.APERTURE_BUSINESS ? path.resolve(process.env.APERTURE_BUSINESS) : process.cwd(),
    input, encoding: "utf8", timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000,
    windowsHide: true,
  });
  return out.trim() ? JSON.parse(out) : null;
}

function roots(opts) {
  const business = path.resolve(opts.business ?? process.env.APERTURE_BUSINESS ?? process.cwd());
  const fallback = path.join(business, ".ocerina-companion");
  const companion = path.resolve(opts.companion ?? process.env.APERTURE_COMPANION ?? fallback);
  return { business, companion };
}
function stateFile(companion) { return path.join(companion, "opelia-native-canary.json"); }
function readState(companion) {
  try { return JSON.parse(fs.readFileSync(stateFile(companion), "utf8")); } catch { return null; }
}
function writeState(companion, value) {
  fs.mkdirSync(companion, { recursive: true });
  fs.writeFileSync(stateFile(companion), `${JSON.stringify(value)}\n`, "utf8");
}

function stableSegments(start) {
  return (Array.isArray(start?.segments) ? start.segments : [])
    .map((item) => ({ segment_id: item.segment_id ?? null, status: item.status ?? null }))
    .sort((left, right) => String(left.segment_id).localeCompare(String(right.segment_id)));
}

function stableSegmentsHash(segments) {
  return createHash("sha256").update(JSON.stringify(segments)).digest("hex");
}

function makeCard({ event, start, comparison, continuity, findStatus, state }) {
  const segments = Array.isArray(start?.segments) ? start.segments : [];
  const ref = start?.ref ?? null;
  return {
    operation: "opelia-native-hook-canary", event,
    self_now: { status: "fallback", source: "deterministic-fallback", missing: ["self:now", "RootRegistry"],
      identity: { agent: "opelia", session: process.env.APERTURE_SESSION ?? null } },
    working_set: { ref, segments: segments.map((item) => item.segment_id), count: segments.length },
    verification: comparison
      ? { before_ref: state?.precompact_ref ?? null, after_ref: ref,
        compare: continuity?.status ?? "unavailable", before_segments_hash: continuity?.before_hash ?? null,
        after_segments_hash: continuity?.after_hash ?? null, oc_ref_compare: comparison?.packet?.status ?? null }
      : { phase: event === "PreCompact" ? "before-compact" : "session-start",
        before_ref: state?.precompact_ref ?? null },
    oc_find: findStatus,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const input = readInput();
  const event = eventFrom(input, opts);
  if (!["SessionStart", "PreCompact"].includes(event)) return;
  const { companion } = roots(opts);
  const findStatus = (() => {
    try { runOc(["f", "self:now", "--json"]); return "ok"; } catch { return "unavailable"; }
  })();
  if (event === "PreCompact" && input.trim()) runOc(["ingest-hook"], { input });
  const prior = readState(companion);
  const startArgs = ["start", "--json"];
  if (event === "SessionStart" && prior?.precompact_ref) startArgs.push("--after-compact");
  const start = runOc(startArgs);
  const segments = stableSegments(start);
  let comparison = null;
  if (event === "SessionStart" && prior?.precompact_ref && start?.ref) {
    try { comparison = runOc(["x", prior.precompact_ref, start.ref, "--json"]); }
    catch { comparison = { packet: { status: "unavailable" } }; }
  }
  const continuity = event === "SessionStart" && prior?.precompact_segments
    ? {
      status: stableSegmentsHash(prior.precompact_segments) === stableSegmentsHash(segments) ? "retained" : "changed",
      before_hash: stableSegmentsHash(prior.precompact_segments), after_hash: stableSegmentsHash(segments),
    }
    : null;
  if (event === "PreCompact") {
    writeState(companion, {
      precompact_ref: start?.ref ?? null, precompact_segments: segments,
      precompact_segments_hash: stableSegmentsHash(segments), session: process.env.APERTURE_SESSION ?? null,
    });
  }
  const output = makeCard({ event, start, comparison, continuity, findStatus, state: prior });
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

try { await main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 0; }
