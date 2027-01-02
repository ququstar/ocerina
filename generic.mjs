import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "./contracts.mjs";

export const PACKET_SCHEMA_VERSION = "ocerina-packet-v1";
export const GENERIC_COMMANDS = Object.freeze({ f: "find", r: "read", x: "compare", p: "pin" });

function text(value) {
  return typeof value === "string" ? value : canonicalJson(value ?? null);
}

/** Build the stable L0 packet. Volatile transport data belongs in raw or aside. */
export function packet({ operation, id = null, content = null, source = null, status = "ok",
  scope = null, epoch = 0, trust = "ring1_workspace", taint = "unmarked" } = {}) {
  if (!GENERIC_COMMANDS[operation] && !["find", "read", "compare", "pin"].includes(operation)) {
    throw new Error(`invalid packet operation: ${operation}`);
  }
  const packetContent = content ?? null;
  return {
    schema_version: PACKET_SCHEMA_VERSION,
    operation,
    id,
    status,
    content_hash: sha256(packetContent),
    source,
    scope,
    epoch: Number.isInteger(epoch) ? epoch : 0,
    trust,
    taint,
  };
}

export function envelope({ operation, packet: value, raw = null, aside = null } = {}) {
  return { schema_version: PACKET_SCHEMA_VERSION, operation, packet: value, raw, aside };
}

export function findPackets(records = [], query = "") {
  const needle = String(query ?? "").trim().toLowerCase();
  const terms = needle.split(/\s+/).filter(Boolean);
  return [...records].filter((record) => {
    if (!terms.length) return true;
    const hay = JSON.stringify(record).toLowerCase();
    return terms.every((term) => hay.includes(term));
  }).sort((a, b) => String(a.segment_id ?? a.id ?? "").localeCompare(String(b.segment_id ?? b.id ?? "")));
}

export function compareValues(left, right) {
  const leftText = text(left);
  const rightText = text(right);
  const leftLines = leftText.split(/\r?\n/);
  const rightLines = rightText.split(/\r?\n/);
  const lineChanges = [];
  const max = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < max; i += 1) {
    if (leftLines[i] !== rightLines[i]) {
      lineChanges.push({ line: i + 1, left: leftLines[i] ?? null, right: rightLines[i] ?? null });
    }
  }
  return {
    equal: leftText === rightText,
    left_hash: sha256(left),
    right_hash: sha256(right),
    changed: leftText === rightText ? [] : ["content"],
    line_summary: { changed_lines: lineChanges.length, changes: lineChanges },
  };
}

const SENSITIVE = new RegExp(
  "(^|[\\\\/])(?:\\.env(?:\\.|$)|[^\\\\/]*\\.env(?:\\.[^\\\\/]+)?$|\\.ssh|\\.gnupg|home[\\\\/]\\.memory"
  + "|\\.?credentials?|\\.?secrets?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\\.pub)?|.*\\.(?:pem|key|p12|pfx))(?:$|[\\\\/])",
  "i",
);

export function parseLocator(value) {
  const input = String(value ?? "");
  const match = input.match(/^(.*?)(?::(\d+)(?:-(\d+))?)?$/);
  const file = match?.[1] ?? input;
  const start = match?.[2] ? Number(match[2]) : null;
  const end = match?.[3] ? Number(match[3]) : start;
  return { input, file, start, end };
}

function assertRealContained(rootDir, targetPath) {
  if (!fs.existsSync(rootDir) || !fs.existsSync(targetPath)) return;
  const realRoot = fs.realpathSync(rootDir);
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("locator outside allowed root");
  if (SENSITIVE.test(rel) || SENSITIVE.test(realTarget)) {
    throw new Error("locator denied: sensitive credential path");
  }
}

export function resolveLocator(value, root) {
  const locator = parseLocator(value);
  const resolvedRoot = path.resolve(root);
  const absolute = path.resolve(resolvedRoot, locator.file);
  const relative = path.relative(resolvedRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("locator outside allowed root");
  if (SENSITIVE.test(relative)) throw new Error("locator denied: sensitive credential path");
  assertRealContained(resolvedRoot, absolute);
  return { ...locator, path: absolute, relative };
}

export function canonicalPinKey(value, root) {
  const locator = resolveLocator(value, root);
  if (fs.existsSync(locator.path) && fs.statSync(locator.path).isFile()) {
    return `path:${path.normalize(locator.path).toLowerCase()}`;
  }
  return `ref:${String(value)}`;
}

export function readLocator(value, root) {
  const locator = resolveLocator(value, root);
  if (!fs.existsSync(locator.path) || !fs.statSync(locator.path).isFile()) throw new Error("locator file not found");
  const full = fs.readFileSync(locator.path, "utf8");
  const lines = full.split(/\r?\n/);
  const start = locator.start ?? 1;
  const end = locator.end ?? lines.length;
  if (start < 1 || end < start) throw new Error("invalid locator line range");
  return {
    ...locator,
    relative: locator.relative.replaceAll(path.sep, "/"),
    text: lines.slice(start - 1, end).join("\n"),
    full_text: full,
    start,
    end,
  };
}

export function lexicalFindDetailed(
  root, query, { maxResults = 200, maxFileBytes = 131072, maxTotalBytes = 2 * 1024 * 1024 } = {},
) {
  const needle = String(query ?? "").toLowerCase();
  if (!needle) {
    return {
      matches: [], truncated: false, truncated_reason: null, bytes_scanned: 0, max_total_bytes: maxTotalBytes,
    };
  }
  if (SENSITIVE.test(needle)) throw new Error("find denied: sensitive credential query");
  const found = [];
  let scannedBytes = 0;
  let truncated = false;
  let truncatedReason = null;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      if ([".git", "node_modules", ".ocerina-companion"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (SENSITIVE.test(rel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        if (stat.size > maxFileBytes) continue;
        if (scannedBytes + stat.size > maxTotalBytes) {
          truncated = true;
          truncatedReason = "byte_budget";
          return;
        }
        scannedBytes += stat.size;
        let textValue;
        try { textValue = fs.readFileSync(full, "utf8"); } catch { continue; }
        const lines = textValue.split(/\r?\n/);
        const hits = lines.map((line, i) => line.toLowerCase().includes(needle) ? i + 1 : null).filter(Boolean);
        if (hits.length || entry.name.toLowerCase().includes(needle)) {
          found.push({ path: rel.replaceAll(path.sep, "/"), lines: hits });
        }
      }
      if (found.length >= maxResults) {
        truncated = true;
        truncatedReason = "result_limit";
        return;
      }
    }
  };
  walk(path.resolve(root));
  return {
    matches: found.sort((a, b) => a.path.localeCompare(b.path)).slice(0, maxResults),
    truncated,
    truncated_reason: truncatedReason,
    bytes_scanned: scannedBytes,
    max_total_bytes: maxTotalBytes,
  };
}

export function lexicalFind(root, query, options = {}) {
  return lexicalFindDetailed(root, query, options).matches;
}

export function pinProposal(ref, { actor = "agent", reason = "" } = {}) {
  if (!ref || typeof ref !== "string") throw new Error("pin requires <ref>");
  return { action: "pin_proposal", ref, actor, reason: String(reason), proposal_only: true };
}
