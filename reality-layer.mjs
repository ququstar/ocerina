// Append-only outer reality records used by doorplates, drift replay, and liveness.
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "./contracts.mjs";

export const DOORPLATES_FILENAME = "doorplates.jsonl";
export const REALITY_LEDGER_FILENAME = "reality-ledger.jsonl";
export const RUNTIME_RECEIPTS_FILENAME = "runtime-receipts.jsonl";

function resolvedDir(companion) {
  if (!companion || typeof companion !== "string") throw new Error("companion is required");
  return path.resolve(companion);
}

function appendJson(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, canonicalJson(record) + "\n", "utf8");
}

function readJson(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return record && typeof record === "object" ? [record] : [];
    } catch {
      return [];
    }
  });
}

function hasHash(file, hash) {
  return readJson(file).some((record) => record.receipt_hash === hash || record.doorplate_hash === hash);
}

export function appendRuntimeReceipt(
  companion,
  {
    event,
    state = null,
    status = null,
    liveness = null,
    lease_id = null,
    session_id = null,
    tick = null,
    reason = null,
    idempotency_key = null,
    meta = null,
    observed_at = new Date().toISOString(),
  } = {},
) {
  const dir = resolvedDir(companion);
  const core = {
    schema_version: "runtime-receipt-v0",
    event: String(event ?? "unknown"),
    state,
    status,
    liveness,
    lease_id,
    session_id,
    tick,
    reason,
    ...(idempotency_key ? { idempotency_key } : {}),
    ...(meta && typeof meta === "object" ? { meta } : {}),
    observed_at,
  };
  const receipt_hash = sha256(core);
  const file = path.join(dir, RUNTIME_RECEIPTS_FILENAME);
  if (idempotency_key && readJson(file).some((record) => record.idempotency_key === idempotency_key)) {
    return readJson(file).find((record) => record.idempotency_key === idempotency_key);
  }
  const record = { ...core, receipt_hash };
  appendJson(file, record);
  return record;
}

export function readRuntimeReceipts(companion) {
  return readJson(path.join(resolvedDir(companion), RUNTIME_RECEIPTS_FILENAME));
}

export function appendDriftLedger(companion, { lease_id = null, tick = null, events = [], observed_at } = {}) {
  const dir = resolvedDir(companion);
  const file = path.join(dir, REALITY_LEDGER_FILENAME);
  const written = [];
  for (const event of events) {
    if (!event || typeof event.path !== "string" || !["created", "changed", "removed"].includes(event.kind)) continue;
    const core = {
      schema_version: "reality-ledger-v0",
      lease_id,
      tick,
      path: event.path,
      kind: event.kind,
      drift_reason: event.drift_reason ?? `file-${event.kind}`,
      old_hash: event.old_hash ?? null,
      new_hash: event.new_hash ?? null,
      observed_at: event.observed_at ?? observed_at ?? new Date().toISOString(),
    };
    const receipt_hash = sha256(core);
    if (hasHash(file, receipt_hash)) continue;
    const record = { ...core, receipt_hash };
    appendJson(file, record);
    written.push(record);
  }
  return written;
}

export function readDriftLedger(companion) {
  return readJson(path.join(resolvedDir(companion), REALITY_LEDGER_FILENAME));
}

export function makeDoorplate(
  {
    ref,
    scope = null,
    epoch = 0,
    receipt = null,
    hash = null,
    source = null,
    expires_at = null,
    issued_at = new Date().toISOString(),
    status = "active",
  } = {},
) {
  const core = {
    schema_version: "doorplate-v0",
    ref: String(ref ?? ""),
    scope,
    epoch: Number.isInteger(epoch) ? epoch : 0,
    receipt,
    hash,
    source,
    status,
    issued_at,
    expires_at,
  };
  return { ...core, doorplate_hash: sha256(core) };
}

export function appendDoorplate(companion, doorplate) {
  const dir = resolvedDir(companion);
  const file = path.join(dir, DOORPLATES_FILENAME);
  const latest = [...readJson(file)].reverse().find((record) => record.ref === doorplate.ref);
  if (latest?.doorplate_hash === doorplate.doorplate_hash) return latest;
  appendJson(file, doorplate);
  return doorplate;
}

export function readDoorplates(companion) {
  return readJson(path.join(resolvedDir(companion), DOORPLATES_FILENAME));
}

export function resolveDoorplate(
  companion,
  ref,
  { scope = null, revoked = new Set(), now = Date.now(), fallback = null } = {},
) {
  const records = readDoorplates(companion);
  const stored = [...records].reverse().find((record) => record.ref === ref);
  const plate = stored ?? fallback;
  if (!plate) return null;
  let status = plate.status ?? "active";
  if (plate.scope && scope && plate.scope !== scope) status = "scope-mismatch";
  else if (
    plate.revoked_at ||
    revoked?.has?.(plate.ref) ||
    (plate.hash && revoked?.has?.(plate.hash)) ||
    (plate.receipt && revoked?.has?.(plate.receipt))
  ) status = "revoked";
  else if (plate.expires_at && Date.parse(plate.expires_at) <= now) status = "expired";
  return { ...plate, status };
}

export function doorplateCommand(ref, command = "oc") {
  return `${command} open ${ref}`;
}
