// P4 pipe: multi-agent collaboration intake from a user-provided public shared directory.
// Reads handoff cards and the frozen ledger read-only, keeps private paths out and classifies member liveness.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TRUSTS, trustMeetM1 } from "../m1-isolation.mjs";
import { isSensitiveTarget, pathInside } from "../m2-policy.mjs";
import { hashItem, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

export const P4_MEMBER_STATES = Object.freeze(["running", "network_error", "quota_exhausted", "idle"]);
const FROZEN_FILENAME = "frozen.json";
const STATUS_FILENAMES = Object.freeze(["member_status.json", "members.json"]);
const CARD_EXTENSIONS = Object.freeze([".json", ".jsonl"]);

function readJsonRecords(file) {
  const text = readBytesWithHashes(file).normalizedText;
  if (file.endsWith(".jsonl")) {
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          throw new Error(`corrupt jsonl record at line ${index + 1}`);
        }
      });
  }
  return JSON.parse(text);
}

function recordsOf(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.records)) return parsed.records;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.members)) return parsed.members;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.cards)) return parsed.cards;
  if (parsed && typeof parsed === "object") return [parsed];
  return null;
}

export function classifyMemberState(entry) {
  if (P4_MEMBER_STATES.includes(entry?.state)) return { state: entry.state, basis: "declared" };
  if (entry?.quota_exhausted === true) return { state: "quota_exhausted", basis: "derived" };
  const hasError = entry?.error !== undefined && entry?.error !== null && entry?.error !== "";
  if (entry?.reachable === false || (hasError && entry?.reachable !== true)) {
    return { state: "network_error", basis: "derived" };
  }
  if (entry?.reachable === true || entry?.running === true || entry?.active === true) {
    return { state: "running", basis: "derived" };
  }
  if (entry?.reachable === undefined && entry?.running === undefined && entry?.active === undefined) {
    return { state: null, basis: "invalid", error: "unknown-state-shape" };
  }
  return { state: "idle", basis: "derived" };
}

function collectRoster(rosterFile, selfAgent, items) {
  let degraded = false;
  const resolved = path.resolve(rosterFile);
  if (isSensitiveTarget(resolved)) {
    items.push(hashItem({ kind: "roster", denied: "sensitive-target", source_uri: pathToFileURL(resolved).href }));
    return true;
  }
  let records;
  try {
    records = recordsOf(readJsonRecords(resolved));
  } catch (error) {
    items.push(
      hashItem({
        kind: "roster",
        denied: "roster-unreadable",
        source_uri: pathToFileURL(resolved).href,
        error: String(error.message),
      }),
    );
    return true;
  }
  if (records === null) {
    items.push(hashItem({ kind: "roster", denied: "roster-shape", source_uri: pathToFileURL(resolved).href }));
    return true;
  }
  for (const entry of records) {
    const classified = classifyMemberState(entry);
    const agentId = String(entry?.agent_id ?? entry?.id ?? "unknown");
    if (!classified.state) degraded = true;
    items.push(
      hashItem({
        kind: "member_status",
        source_uri: pathToFileURL(resolved).href,
        agent_id: agentId,
        is_self: Boolean(selfAgent) && agentId === String(selfAgent),
        state: classified.state,
        basis: classified.basis,
        error: classified.error ?? null,
        note:
          classified.state === "quota_exhausted" ? "quota_exhausted is a normal liveness state, not a failure" : null,
      }),
    );
  }
  return degraded;
}

function collectSharedDir(sharedDir, selfAgent, items) {
  let degraded = false;
  let sawContent = false;
  const cardTrusts = [];
  const entries = fs
    .readdirSync(sharedDir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const file = path.join(sharedDir, entry.name);
    const sourceUri = pathToFileURL(file).href;
    if (!pathInside(sharedDir, file)) {
      degraded = true;
      items.push(hashItem({ kind: "shared_file", source_uri: sourceUri, denied: "escaping-path" }));
      continue;
    }
    if (isSensitiveTarget(file)) {
      degraded = true;
      items.push(hashItem({ kind: "shared_file", source_uri: sourceUri, denied: "sensitive-target" }));
      continue;
    }
    if (!CARD_EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) continue;
    let parsed;
    try {
      parsed = readJsonRecords(file);
    } catch (error) {
      degraded = true;
      items.push(
        hashItem({
          kind: "shared_file",
          source_uri: sourceUri,
          denied: "unreadable",
          error: String(error.message),
        }),
      );
      continue;
    }
    const records = recordsOf(parsed);
    if (records === null) {
      degraded = true;
      items.push(hashItem({ kind: "shared_file", source_uri: sourceUri, denied: "shape" }));
      continue;
    }
    sawContent = true;
    if (entry.name === FROZEN_FILENAME) {
      items.push(
        hashItem({
          kind: "frozen_ledger",
          source_uri: sourceUri,
          record_count: records.length,
          frozen_entries: records.map((r) => String(r?.id ?? r?.path ?? r?.name ?? "")).filter((x) => x !== ""),
        }),
      );
      continue;
    }
    if (STATUS_FILENAMES.includes(entry.name)) {
      for (const record of records) {
        const classified = classifyMemberState(record);
        if (!classified.state) degraded = true;
        const agentId = String(record?.agent_id ?? record?.id ?? "unknown");
        items.push(
          hashItem({
            kind: "member_status",
            source_uri: sourceUri,
            agent_id: agentId,
            is_self: Boolean(selfAgent) && agentId === String(selfAgent),
            state: classified.state,
            basis: classified.basis,
            error: classified.error ?? null,
          }),
        );
      }
      continue;
    }
    for (const record of records) {
      const cardTrust = TRUSTS.includes(record?.trust) ? record.trust : "ring2_external";
      cardTrusts.push(cardTrust);
      const payloadPath = record?.payload_path ?? record?.file;
      const card = {
        kind: "handoff_card",
        source_uri: sourceUri,
        card_id: record?.card_id ?? record?.id ?? null,
        from_agent: record?.from !== undefined ? String(record.from) : null,
        to_agent: record?.to !== undefined ? String(record.to) : null,
        subject: record?.subject !== undefined ? String(record.subject) : null,
        handoff_state: record?.state !== undefined ? String(record.state) : "open",
        verification: record?.verified === true ? "verified_source" : "unverified_rumor",
        trust: cardTrust,
        is_self:
          Boolean(selfAgent) &&
          (String(record?.from ?? "") === String(selfAgent) || String(record?.to ?? "") === String(selfAgent)),
      };
      if (payloadPath !== undefined && payloadPath !== null) {
        const resolved = path.resolve(sharedDir, String(payloadPath));
        if (isSensitiveTarget(resolved) || !pathInside(sharedDir, resolved)) {
          card.payload_denied = "sensitive-or-escaping-path";
          degraded = true;
        } else {
          card.payload_exists = fs.existsSync(resolved);
        }
      }
      items.push(hashItem(card));
    }
  }
  return { degraded, sawContent, cardTrusts };
}

export function runP4Peers(options = {}) {
  const items = [];
  let degraded = false;
  let sawContent = false;
  const trustVotes = ["ring1_workspace"];

  if (typeof options.rosterFile === "string" && options.rosterFile) {
    sawContent = true;
    if (collectRoster(options.rosterFile, options.selfAgent, items)) degraded = true;
  }

  let cardTrusts = [];
  if (typeof options.sharedDir === "string" && options.sharedDir) {
    const resolved = path.resolve(options.sharedDir);
    if (isSensitiveTarget(resolved)) throw new Error("p4 refuses a sensitive-target shared directory");
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const shared = collectSharedDir(resolved, options.selfAgent, items);
      sawContent = sawContent || shared.sawContent;
      degraded = degraded || shared.degraded;
      cardTrusts = shared.cardTrusts;
    }
  }

  if (cardTrusts.length > 0) trustVotes.push(...cardTrusts);
  const trust = sawContent ? trustMeetM1(...trustVotes) : "ring1_workspace";
  const status = degraded ? "degraded" : sawContent && items.length > 0 ? "ok" : "idle";
  return pipeEnvelope({
    pipe: "p4",
    items,
    status,
    degraded,
    scope: options.scope ?? "public",
    trust,
    sourceUri:
      options.sourceUri ??
      (options.sharedDir ? pathToFileURL(path.resolve(options.sharedDir)).href : "pipe://p4/peers"),
    now: options.now,
    ttlMs: options.ttlMs,
  });
}

export function parseP4Argv(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--shared-dir") options.sharedDir = argv[++i];
    else if (flag === "--roster") options.rosterFile = argv[++i];
    else if (flag === "--self-agent") options.selfAgent = argv[++i];
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(runP4Peers(parseP4Argv(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
