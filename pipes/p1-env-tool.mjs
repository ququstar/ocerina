// P1 pipe: strictly read-only local environment, file-tail and channel tri-state probe.
// Usable as an ESM module (runP1Probe) and as a standalone CLI emitting m3-pipe-v0 JSON on stdout.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256 } from "../contracts.mjs";
import { isSensitiveTarget, normalizeEndpoint, pathInside } from "../m2-policy.mjs";
import { hashItem, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

export const P1_CHANNEL_STATES = Object.freeze(["reachable", "idle_no_traffic", "unreachable_error"]);
const DEFAULT_TAIL_LINES = 20;
const PROBE_TIMEOUT_MS = 5000;

function timedProbe(tool, command, args) {
  const started = process.hrtime.bigint();
  const latency = () => Number((process.hrtime.bigint() - started) / 1000000n);
  try {
    const output = execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    return { tool, available: true, version: output, latency_ms: latency(), error: null };
  } catch (error) {
    return { tool, available: false, version: null, latency_ms: latency(), error: String(error.message) };
  }
}

export function probeFileEntry(target, { tailLines = DEFAULT_TAIL_LINES, allowDirs = [] } = {}) {
  const resolved = path.resolve(target);
  const base = { kind: "file", source_uri: resolved };
  if (isSensitiveTarget(resolved)) {
    return hashItem({ ...base, denied: "sensitive-target", readable: false });
  }
  if (allowDirs.length > 0 && !allowDirs.some((dir) => pathInside(path.resolve(dir), resolved))) {
    return hashItem({ ...base, denied: "outside-allow-dir", readable: false });
  }
  if (!fs.existsSync(resolved)) {
    return hashItem({ ...base, exists: false, error: "not-found" });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return hashItem({ ...base, exists: true, error: "not-a-file" });
  }
  const bytes = readBytesWithHashes(resolved);
  const text = bytes.normalizedText;
  const tail = text
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .slice(-tailLines);
  return hashItem({
    ...base,
    exists: true,
    size: stat.size,
    mtime_ms: Math.round(stat.mtimeMs),
    sha256: bytes.normalized_hash,
    raw_hash: bytes.raw_hash,
    normalized_hash: bytes.normalized_hash,
    tail_lines: tail,
  });
}

export function classifyChannelState(entry) {
  const name = String(entry?.name ?? entry?.channel ?? "channel");
  const source_uri = entry?.source_uri ?? entry?.url ?? `declared://channel/${name}`;
  if (P1_CHANNEL_STATES.includes(entry?.state)) {
    return { name, state: entry.state, basis: "declared" };
  }
  if (entry?.reachable === false) return { name, state: "unreachable_error", basis: "derived" };
  if (entry?.reachable === true) {
    const state = entry.has_traffic === false ? "idle_no_traffic" : "reachable";
    return { name, state, basis: "derived" };
  }
  return { name, state: null, basis: "invalid", error: "unknown-state-shape" };
}

async function probeUrlEntry(rawUrl) {
  const base = { kind: "channel", source_uri: String(rawUrl) };
  let origin;
  try {
    origin = normalizeEndpoint(rawUrl);
  } catch (error) {
    return hashItem({ ...base, denied: "invalid-endpoint", error: String(error.message) });
  }
  if (typeof fetch !== "function") {
    return hashItem({ ...base, url_origin: origin, state: "unreachable_error", error: "no-fetch-runtime" });
  }
  const started = process.hrtime.bigint();
  try {
    const response = await fetch(origin, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const latency_ms = Number((process.hrtime.bigint() - started) / 1000000n);
    return hashItem({ ...base, url_origin: origin, state: "reachable", http_status: response.status, latency_ms });
  } catch (error) {
    const latency_ms = Number((process.hrtime.bigint() - started) / 1000000n);
    return hashItem({
      ...base,
      url_origin: origin,
      state: "unreachable_error",
      latency_ms,
      error: String(error.message),
    });
  }
}

export async function runP1Probe(options = {}) {
  const files = Array.isArray(options.files) ? options.files : [];
  const probeUrls = Array.isArray(options.probeUrls) ? options.probeUrls : [];
  const allowDirs = Array.isArray(options.allowDirs) ? options.allowDirs : [];
  const tailLines =
    Number.isInteger(options.tailLines) && options.tailLines > 0 ? options.tailLines : DEFAULT_TAIL_LINES;
  const items = [];
  let degraded = false;

  for (const entry of [timedProbe("node", process.execPath, ["--version"]), timedProbe("git", "git", ["--version"])]) {
    if (!entry.available) degraded = true;
    items.push(hashItem({ kind: "runtime", ...entry }));
  }

  for (const file of files) {
    const item = probeFileEntry(file, { tailLines, allowDirs });
    if (item.denied || item.error) degraded = true;
    items.push(item);
  }

  if (typeof options.channelStateFile === "string" && options.channelStateFile) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.resolve(options.channelStateFile), "utf8"));
    } catch (error) {
      degraded = true;
      items.push(hashItem({ kind: "channel", denied: "channel-state-unreadable", error: String(error.message) }));
    }
    if (parsed !== undefined) {
      const channels = Array.isArray(parsed) ? parsed : parsed?.channels;
      if (!Array.isArray(channels)) {
        degraded = true;
        items.push(
          hashItem({
            kind: "channel",
            denied: "channel-state-shape",
            error: "expected array or {channels:[...]}",
          }),
        );
      }
      for (const channel of Array.isArray(channels) ? channels : []) {
        const classified = classifyChannelState(channel);
        if (!classified.state) degraded = true;
        items.push(hashItem({ kind: "channel", ...classified }));
      }
    }
  }

  for (const url of probeUrls) {
    const item = await probeUrlEntry(url);
    if (item.denied || item.state === "unreachable_error") degraded = true;
    items.push(item);
  }

  const hasWork = files.length > 0 || probeUrls.length > 0 || Boolean(options.channelStateFile);
  const status = degraded ? "degraded" : hasWork ? "ok" : "idle";
  return pipeEnvelope({
    pipe: "p1",
    items,
    status,
    degraded,
    scope: options.scope ?? "public",
    trust: "ring1_workspace",
    sourceUri: options.sourceUri ?? "pipe://p1/local-machine",
    now: options.now,
    ttlMs: options.ttlMs,
  });
}

export function parseP1Argv(argv) {
  const options = { files: [], allowDirs: [], probeUrls: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--file") options.files.push(argv[++i]);
    else if (flag === "--allow-dir") options.allowDirs.push(argv[++i]);
    else if (flag === "--probe-url") options.probeUrls.push(argv[++i]);
    else if (flag === "--tail-lines") options.tailLines = Number.parseInt(argv[++i], 10);
    else if (flag === "--channel-state") options.channelStateFile = argv[++i];
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runP1Probe(parseP1Argv(process.argv.slice(2)))
    .then((envelope) => {
      console.log(JSON.stringify(envelope, null, 2));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
