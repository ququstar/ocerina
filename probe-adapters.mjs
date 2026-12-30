import { sha256 } from "./contracts.mjs";

function firstString(...values) {
  for (const value of values) if (typeof value === "string" && value.trim()) return value;
  return "";
}

function firstRef(...values) {
  for (const value of values) {
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return String(value);
  }
  return "";
}

function pointerPart(value) {
  const cleaned = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  let out = "";
  for (const ch of cleaned) out += ch.codePointAt(0) > 0x7f || /[A-Za-z0-9._~-]/.test(ch)
    ? ch : encodeURIComponent(ch);
  out = out.replace(/\.{2,}/g, (run) => Array.from(run, () => "%2E").join(""));
  return out === "." ? "%2E" : out;
}

function embeddedMeta(record) {
  return record?.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
    ? record.metadata : {};
}

function normalizedMemoryText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function spanFromGeneric(record, meta) {
  for (const candidate of [record.source_span, meta.source_span]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const start = candidate.line_start;
    const end = candidate.line_end;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start) {
      return { ...candidate, line_start: start, line_end: end };
    }
  }
  const start = Number.isInteger(record.line_start) ? record.line_start : meta.line_start;
  const end = Number.isInteger(record.line_end) ? record.line_end : meta.line_end;
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start
    ? { line_start: start, line_end: end } : null;
}

function genericRecordText(record, meta, format) {
  if (format === "mcp-relation") {
    const direct = firstString(record.summary, record.text, record.fact);
    if (direct) return direct;
    const from = firstString(record.from, meta.from);
    const to = firstString(record.to, meta.to);
    const rel = firstString(
      record.relationType, record.relation_type, meta.relationType, meta.relation_type,
    ) || "relates_to";
    if (from || to) return `${from || "?"} ${rel} ${to || "?"}`;
  }
  const direct = firstString(record.summary, record.memory, record.fact, record.text,
    record.content, record.statement, record.message);
  if (direct) return direct;
  const observations = Array.isArray(record.observations) ? record.observations
    : Array.isArray(meta.observations) ? meta.observations : null;
  if (observations) {
    const joined = observations.filter((item) => typeof item === "string" && item.trim()).join("; ");
    if (joined) return joined;
  }
  return format === "mcp-entity" ? firstString(record.name, record.entityType) : "";
}

function genericPointer(manifest, format, record, meta, text) {
  const explicit = firstString(record.source_uri, record.uri, record.path, meta.source_uri, meta.uri, meta.path);
  if (explicit) return explicit;
  if (format === "mcp-relation") {
    const from = pointerPart(firstString(record.from, meta.from) || "unknown");
    const rel = pointerPart(firstString(
      record.relationType, record.relation_type, meta.relationType, meta.relation_type,
    ) || "relates_to");
    const to = pointerPart(firstString(record.to, meta.to) || "unknown");
    return `mcp://memory/relation/${from}/${rel}/${to}`;
  }
  const id = firstRef(record.id, record.uuid, record.name, record.entity_id, meta.id, meta.uuid, meta.name);
  const token = pointerPart(id || `record-${sha256(normalizedMemoryText(text)).slice(0, 12)}`);
  if (format === "mem0") return `mem0://${token}`;
  if (format === "graphiti") return `graphiti://edge/${token}`;
  if (format === "mcp-entity") return `mcp://memory/entity/${token}`;
  return `${manifest.id}://${token}`;
}

function genericRecordPacket(record, manifest, format) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const meta = embeddedMeta(record);
  const text = genericRecordText(record, meta, format);
  if (!text) return null;
  const packet = {
    kind: record.kind === "counterevidence" ? "counterevidence" : "evidence",
    summary: text,
    source_uri: genericPointer(manifest, format, record, meta, text),
  };
  const span = spanFromGeneric(record, meta);
  if (span) packet.source_span = span;
  const externalId = firstRef(record.id, record.uuid, record.name, meta.id);
  if (externalId) packet.id = externalId;
  const hash = record.content_hash !== undefined
    ? record.content_hash
    : record.hash !== undefined ? record.hash : meta.content_hash;
  if (hash !== undefined) packet.content_hash = hash;
  for (const key of ["scope", "epoch", "trust", "trigger", "expires_at", "status", "superseded", "against_hash",
    "evidence_refs", "counterevidence_valid", "possible_conflict", "inconclusive", "data_only", "taint"])
    if (record[key] !== undefined) packet[key] = record[key];
  for (const key of ["invalid_at", "valid_at", "created_at"]) {
    const value = record[key] !== undefined ? record[key] : meta[key];
    if (value !== undefined && value !== null && value !== "") packet[key] = value;
  }
  const rawScore = record.score !== undefined ? record.score : meta.score;
  if (typeof rawScore === "number" && Number.isFinite(rawScore) && Math.abs(rawScore) <= 1e9) {
    packet.provider_score = rawScore;
  }
  return packet;
}

function genericEntries(value) {
  if (Array.isArray(value)) return { format: "array", entries: value.map((record) => ({ format: "array", record })) };
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value.results)) {
    return { format: "mem0", entries: value.results.map((record) => ({ format: "mem0", record })) };
  }
  if (Array.isArray(value.edges)) {
    return { format: "graphiti", entries: value.edges.map((record) => ({ format: "graphiti", record })) };
  }
  if (Array.isArray(value.entities)) {
    const entries = value.entities.map((record) => ({ format: "mcp-entity", record }));
    if (Array.isArray(value.relations)) {
      for (const record of value.relations) entries.push({ format: "mcp-relation", record });
    }
    return { format: "mcp", entries };
  }
  if (Array.isArray(value.passages)) {
    return { format: "passages", entries: value.passages.map((record) => ({ format: "passages", record })) };
  }
  return null;
}

export function normalizeGenericOutput(raw, manifest, costMs, root = {}) {
  const detected = genericEntries(raw);
  if (!detected) return null;
  const packets = detected.entries
    .map((entry) => genericRecordPacket(entry.record, manifest, entry.format))
    .filter(Boolean);
  const provenance = Array.isArray(root.provenance)
    ? root.provenance.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [{ source: manifest.id, adapter: `generic-json:${detected.format}`, status: "ok" }];
  return { packets: manifest.kind === "pipe" ? packets : [], proposals: [], provenance,
    cost_ms: Math.max(0, Math.round(costMs)), adapter: `generic-json:${detected.format}` };
}

const TRUST_WEIGHTS = Object.freeze({ ring0_local: 1, ring1_workspace: 0.94, ring2_external: 0.88 });

function exactMatch(packet, query) {
  const target = String(query ?? "").trim().toLowerCase();
  if (!target) return false;
  const candidates = [packet?.id, packet?.uuid, packet?.name, packet?.entity_name,
    packet?.entityName, packet?.entity_id];
  const uri = typeof packet?.source_uri === "string" ? packet.source_uri : "";
  const match = uri.match(/^mcp:\/\/memory\/entity\/([^/?#]+)/i);
  if (match) candidates.push(decodeURIComponent(match[1]));
  return candidates.some((value) => (typeof value === "string" || typeof value === "number") &&
    String(value).trim().toLowerCase() === target);
}

function tier(packet) {
  if (packet?.superseded === true) return 3;
  if (packet?.kind === "counterevidence" && packet.counterevidence_valid === true) return 1;
  if (packet?.kind === "counterevidence") return 2;
  return 0;
}

export function rankProbePackets(entries, query = "") {
  const groups = new Map();
  for (const entry of entries) {
    entry.exactMatch = exactMatch(entry.packet, query);
    if (!groups.has(entry.provider)) groups.set(entry.provider, []);
    groups.get(entry.provider).push(entry);
  }
  const ranked = [];
  for (const [providerId, group] of groups) {
    const ordered = [...group].sort((a, b) => {
      if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
      const scoreA = Number.isFinite(a.packet?.provider_score) ? a.packet.provider_score : null;
      const scoreB = Number.isFinite(b.packet?.provider_score) ? b.packet.provider_score : null;
      if (scoreA !== null && scoreB !== null && scoreA !== scoreB) return scoreB - scoreA;
      return a.index - b.index;
    });
    ordered.forEach((entry, pos) => {
      const providerRank = pos + 1;
      const span = entry.packet.source_span;
      const primary = Boolean(span && Number.isInteger(span.line_start) && Number.isInteger(span.line_end));
      const trust = TRUST_WEIGHTS[entry.packet.trust] === undefined ? "ring2_external" : entry.packet.trust;
      const base = 1 / (60 + providerRank);
      const weighted = base * (primary ? 1 : 0.65) * TRUST_WEIGHTS[trust] *
        (entry.packet.superseded ? 0.1 : 1) * (entry.exactMatch ? 2.5 : 1);
      entry.weighted = weighted;
      entry.packet = { ...entry.packet, provider: providerId, provider_rank: providerRank,
        primary, exact_match: entry.exactMatch, rrf_score: base, rrf_weighted: Number(weighted.toFixed(8)) };
      ranked.push(entry);
    });
  }
  ranked.sort((a, b) => tier(a.packet) - tier(b.packet) ||
    (b.packet.exact_match ? 1 : 0) - (a.packet.exact_match ? 1 : 0) ||
    b.weighted - a.weighted || a.provider.localeCompare(b.provider) ||
    a.packet.provider_rank - b.packet.provider_rank || a.index - b.index);
  return ranked;
}
