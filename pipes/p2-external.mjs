// P2 pipe: external-world archive intake and allow-listed endpoint verification.
// Every produced item is force-tagged ring2_external; unchecked content must never be laundered as verified.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isSensitiveTarget, loadPolicy, normalizeEndpoint } from "../m2-policy.mjs";
import { DEFAULT_TTL_MS, hashItem, isoDate, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

export const P2_VERIFICATIONS = Object.freeze(["verified_source", "unverified_rumor", "unavailable"]);
const PROBE_TIMEOUT_MS = 8000;

function classifyVerification(entry) {
  const raw = entry?.verification;
  if (P2_VERIFICATIONS.includes(raw)) return raw;
  if (raw === undefined && entry?.verified === true) return "verified_source";
  if (raw === undefined && entry?.verified === false) return "unverified_rumor";
  return "unverified_rumor";
}

function archiveEntries(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.items)) return parsed.items;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) return parsed.entries;
  return null;
}

async function probeEndpoint(rawUrl, allowEndpoints) {
  const base = { kind: "external_probe", source_uri: String(rawUrl), verification: "unavailable" };
  let origin;
  try {
    origin = normalizeEndpoint(rawUrl);
  } catch (error) {
    return hashItem({
      ...base,
      denied: "invalid-endpoint",
      resolution: "not_found_or_denied",
      error: String(error.message),
    });
  }
  if (!allowEndpoints.includes(origin)) {
    return hashItem({
      ...base,
      url_origin: origin,
      denied: "endpoint-not-allowed",
      resolution: "not_found_or_denied",
    });
  }
  if (typeof fetch !== "function") {
    return hashItem({
      ...base,
      url_origin: origin,
      verification: "unavailable",
      resolution: "not_found_or_denied",
      error: "no-fetch-runtime",
    });
  }
  try {
    const response = await fetch(origin, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return hashItem({
      ...base,
      url_origin: origin,
      verification: "verified_source",
      http_status: response.status,
    });
  } catch (error) {
    return hashItem({
      ...base,
      url_origin: origin,
      verification: "unavailable",
      resolution: "not_found_or_denied",
      error: String(error.message),
    });
  }
}

export async function runP2External(options = {}) {
  const archiveFiles = Array.isArray(options.archiveFiles) ? options.archiveFiles : [];
  const probeUrls = Array.isArray(options.probeUrls) ? options.probeUrls : [];
  const allowEndpoints = options.policy
    ? options.policy.allow_endpoints
    : typeof options.policyFile === "string" && options.policyFile
      ? loadPolicy(options.policyFile).allow_endpoints
      : [];
  const captured = isoDate(options.now);
  const ttl = Number.isInteger(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const expiresAt = new Date(captured.getTime() + ttl).toISOString();
  const items = [];
  let degraded = false;
  let externalChecked = false;

  for (const file of archiveFiles) {
    const resolved = path.resolve(file);
    const base = { kind: "external_archive", source_uri: pathToFileURL(resolved).href, expires_at: expiresAt };
    if (isSensitiveTarget(resolved)) {
      degraded = true;
      items.push(
        hashItem({
          ...base,
          denied: "sensitive-target",
          trust: "ring2_external",
          verification: "unavailable",
        }),
      );
      continue;
    }
    let entries;
    try {
      const archive = readBytesWithHashes(resolved);
      entries = archiveEntries(JSON.parse(archive.normalizedText));
      base.raw_hash = archive.raw_hash;
      base.normalized_hash = archive.normalized_hash;
    } catch (error) {
      degraded = true;
      items.push(
        hashItem({
          ...base,
          denied: "archive-unreadable",
          resolution: "not_found_or_denied",
          trust: "ring2_external",
          verification: "unavailable",
          error: String(error.message),
        }),
      );
      continue;
    }
    if (entries === null) {
      degraded = true;
      items.push(
        hashItem({
          ...base,
          denied: "archive-shape",
          resolution: "not_found_or_denied",
          trust: "ring2_external",
          verification: "unavailable",
          error: "expected an array or {items:[...]} / {entries:[...]}",
        }),
      );
      continue;
    }
    externalChecked = true;
    for (const entry of entries) {
      const verification = classifyVerification(entry);
      if (verification === "unavailable") degraded = true;
      const origin = typeof entry?.url === "string" && entry.url ? String(entry.url) : null;
      items.push(
        hashItem({
          ...base,
          kind: "external_doc",
          doc_uri: origin,
          title: entry?.title !== undefined ? String(entry.title) : null,
          summary: entry?.summary !== undefined ? String(entry.summary) : null,
          origin_claim: entry?.source !== undefined ? String(entry.source) : null,
          trust: "ring2_external",
          verification,
          expires_at: expiresAt,
        }),
      );
    }
  }

  for (const url of probeUrls) {
    const probed = await probeEndpoint(url, allowEndpoints);
    const stamped = { ...probed, trust: "ring2_external", expires_at: expiresAt };
    if (stamped.denied || stamped.verification === "unavailable") degraded = true;
    if (stamped.verification === "verified_source") externalChecked = true;
    items.push(hashItem(stamped));
  }

  if (!externalChecked) {
    degraded = true;
    items.push(
      hashItem({
        kind: "absence",
        absence: "external_unchecked",
        trust: "ring2_external",
        verification: "unavailable",
        expires_at: expiresAt,
        note: "no readable archive and no successful allow-listed endpoint check",
      }),
    );
  }

  const status = degraded ? "degraded" : "ok";
  return pipeEnvelope({
    pipe: "p2",
    items,
    status,
    degraded,
    scope: options.scope ?? "public",
    trust: "ring2_external",
    sourceUri: options.sourceUri ?? "pipe://p2/external",
    now: captured,
    ttlMs: ttl,
  });
}

export function parseP2Argv(argv) {
  const options = { archiveFiles: [], probeUrls: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--archive") options.archiveFiles.push(argv[++i]);
    else if (flag === "--probe-url") options.probeUrls.push(argv[++i]);
    else if (flag === "--policy") options.policyFile = argv[++i];
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runP2External(parseP2Argv(process.argv.slice(2)))
    .then((envelope) => {
      console.log(JSON.stringify(envelope, null, 2));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
