import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../contracts.mjs";
import { assemble } from "../assembly.mjs";
import {
  GENERIC_COMMANDS,
  canonicalPinKey,
  compareValues,
  envelope,
  findPackets,
  lexicalFindDetailed,
  packet as makePacket,
  pinProposal,
  readLocator,
  resolveLocator,
} from "../generic.mjs";
import { compactSegmentRecord, readIngestSegments, resolveFrameHash } from "./state.mjs";

export function pinLedger(companion, business, ref) {
  const file = path.join(companion, "generic-pins.jsonl");
  if (!fs.existsSync(file)) return { file, key: canonicalPinKey(ref, business), records: [] };
  const key = canonicalPinKey(ref, business);
  const records = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse)
    .filter((item) => (item.key ?? `ref:${item.ref}`) === key || item.ref === ref);
  return { file, key, records };
}

export function forgottenTarget(companion, business, ref) {
  const state = pinLedger(companion, business, ref);
  return state.records.some((item) => item.action === "forget") ? state : null;
}

function genericTarget(companion, business, ref) {
  const forgotten = forgottenTarget(companion, business, ref);
  if (forgotten) return {
    id: ref, content: { ref, status: "forgotten" }, raw: null, kind: "forgotten",
    source: { locator: ref, tombstone: true }, status: "forgotten",
  };
  const locator = resolveLocator(ref, business);
  if (fs.existsSync(locator.path) && fs.statSync(locator.path).isFile()) {
    const read = readLocator(ref, business);
    return {
      id: read.relative + (read.start ? `:${read.start}-${read.end}` : ""),
      content: read.text,
      raw: { path: read.relative, text: read.full_text },
      kind: "path",
      source: { path: read.relative, start: read.start, end: read.end },
    };
  }
  const resolved = resolveFrameHash(companion, ref);
  if (resolved.kind === "projection") {
    return { id: ref, content: resolved.projection, raw: resolved, kind: resolved.kind };
  }
  if (resolved.kind === "segment") return {
    id: resolved.segment.segment_id ?? ref,
    content: compactSegmentRecord(resolved.segment),
    raw: resolved.segment,
    kind: resolved.kind,
  };
  if (resolved.kind === "evidence") return {
    id: resolved.item.content_hash ?? ref,
    content: resolved.item,
    raw: resolved.item,
    kind: resolved.kind,
  };
  return { id: ref, content: resolved, raw: resolved, kind: resolved.kind };
}

function printGeneric(out, json) {
  console.log(JSON.stringify(out, null, json ? 2 : 0));
}

export function runGenericCommand(cmd, opts, business, companion) {
  const operation = GENERIC_COMMANDS[cmd];
  if (!operation) return false;
  if (operation === "find") {
    const query = opts.query ?? opts.positionals.shift() ?? "";
    const records = findPackets(readIngestSegments(companion), query);
    const lexicalInfo = lexicalFindDetailed(business, query);
    const lexical = lexicalInfo.matches;
    const ingestState = records.map((record) => {
      const recordPath = record.path ?? record.file ?? record.source_path ?? null;
      return { record, recordPath, state: recordPath ? forgottenTarget(companion, business, recordPath) : null };
    });
    const packets = ingestState.map(({ record, recordPath, state }) => makePacket({
      operation,
      id: record.segment_id ?? recordPath ?? null,
      content: state ? { ref: recordPath, status: "forgotten" } : compactSegmentRecord(record),
      source: record.source ?? "ingest-hook",
      scope: record.scope ?? null,
      epoch: record.epoch ?? 0,
      trust: record.trust ?? "ring1_workspace",
      taint: record.taint ?? "unmarked",
      status: state ? "forgotten" : "ok",
    }));
    const lexicalState = lexical.map((item) => ({
      item,
      state: forgottenTarget(companion, business, item.path),
    }));
    const lexicalPackets = lexicalState.map(({ item, state }) => makePacket({
      operation,
      id: item.path,
      content: state ? { ref: item.path, status: "forgotten" } : item,
      source: "workspace",
      status: state ? "forgotten" : "ok",
    }));
    const allPackets = [...packets, ...lexicalPackets];
    const assembly = assemble({
      packets: allPackets.map((item) => ({ ...item, slot: item.slot ?? "evidence", content: item.content ?? item.id })),
      budgetTokens: opts.full ? 4096 : 320,
      maxPerSlot: opts.maxPackets ?? (opts.full ? 200 : 4),
      shadow: true,
    });
    const selectedIds = new Set(assembly.frame.map((item) => item.packet_id));
    const visiblePackets = opts.full ? allPackets : allPackets.filter((item) => selectedIds.has(item.id));
    printGeneric(envelope({
      operation,
      packet: visiblePackets,
      raw: {
        ingest: ingestState.map(({ record, state }) => (state ? null : record)),
        lexical: lexicalState.map(({ item, state }) => (state ? null : item)),
      },
      aside: {
        query: String(query),
        count: allPackets.length,
        selected: visiblePackets.length,
        budget_tokens: assembly.budget_tokens,
        assembly: assembly.record,
        lexical_truncated: lexicalInfo.truncated,
        lexical_truncated_reason: lexicalInfo.truncated_reason,
        lexical_bytes_scanned: lexicalInfo.bytes_scanned,
        deterministic: true,
      },
    }), opts.json);
    return true;
  }
  if (operation === "pin") {
    const ref = opts.positionals.shift() ?? opts.frameHash;
    const proposal = pinProposal(ref, { reason: opts.reason ?? "" });
    const action = opts.pinAction ?? "proposal";
    const ledger = pinLedger(companion, business, ref);
    const file = ledger.file;
    let history = ledger.records;
    const tombstoned = history.some((item) => item.action === "forget");
    if (opts.pinRead || action !== "proposal") {
      if (action !== "proposal" && tombstoned) {
        printGeneric(envelope({
          operation,
          packet: makePacket({
            operation, id: ref, content: { action, ref }, source: "companion", status: "tombstoned",
          }),
          raw: history,
          aside: { ...proposal, action, proposal_only: false, tombstoned: true },
        }), opts.json);
        return true;
      }
      if (action !== "proposal") {
        fs.mkdirSync(companion, { recursive: true });
        const record = {
          schema_version: "ocerina-pin-v1",
          action,
          ref,
          key: ledger.key,
          reason: opts.reason ?? "",
          observed_at: new Date().toISOString(),
        };
        fs.appendFileSync(file, canonicalJson(record) + "\n", "utf8");
        history = [...history, record];
      }
    }
    const content = action === "proposal" ? proposal : { action, ref, reason: opts.reason ?? "" };
    printGeneric(envelope({
      operation,
      packet: makePacket({
        operation,
        id: ref,
        content,
        source: "companion",
        status: action === "proposal" ? "proposal" : "recorded",
      }),
      raw: history,
      aside: {
        ...proposal,
        action,
        proposal_only: action === "proposal",
        tombstoned: action === "forget" || tombstoned,
      },
    }), opts.json);
    return true;
  }
  const refs = opts.positionals.length ? [...opts.positionals] : [opts.frameHash];
  const ref = refs.shift();
  if (!ref) throw new Error(`${cmd} requires <ref>`);
  const first = genericTarget(companion, business, ref);
  if (operation === "read") {
    if (refs.length) {
      const targets = [first, ...refs.map((item) => genericTarget(companion, business, item))];
      printGeneric(envelope({
        operation,
        packet: targets.map((target) => makePacket({
          operation, id: target.id, content: target.content, source: target.kind, status: target.status ?? "ok",
        })),
        raw: targets.some((target) => target.status === "forgotten") ? null : targets.map((target) => target.raw),
        aside: { refs, count: targets.length },
      }), opts.json);
      return true;
    }
    printGeneric(envelope({
      operation,
      packet: makePacket({
        operation, id: first.id, content: first.content, source: first.kind, status: first.status ?? "ok",
      }),
      raw: first.raw,
      aside: { kind: first.kind, ref, status: first.status ?? "ok" },
    }), opts.json);
    return true;
  }
  const secondRef = refs.shift() ?? opts.positionals.shift();
  if (!secondRef) throw new Error("x requires <ref> <ref>");
  const second = genericTarget(companion, business, secondRef);
  const comparison = compareValues(first.content, second.content);
  const forgotten = first.status === "forgotten" || second.status === "forgotten";
  const comparisonRaw = opts.full ? { left: first.raw, right: second.raw } : {
    left: { ref: first.source ?? ref, hash: comparison.left_hash },
    right: { ref: second.source ?? secondRef, hash: comparison.right_hash },
  };
  printGeneric(envelope({
    operation,
    packet: makePacket({
      operation,
      id: `${first.id}:${second.id}`,
      content: forgotten ? { status: "forgotten", left: first.id, right: second.id } : comparison,
      source: "local",
      status: forgotten ? "forgotten" : comparison.equal ? "equal" : "changed",
    }),
    raw: forgotten ? null : comparisonRaw,
    aside: { left: first.source ?? ref, right: second.source ?? secondRef, full: Boolean(opts.full) },
  }), opts.json);
  return true;
}
