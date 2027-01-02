import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256 } from './contracts.mjs';
import { canonicalPinKey } from './generic.mjs';
import { isSensitiveTarget, loadControl, pathInside } from './m2-policy.mjs';
import { assemble } from './assembly.mjs';
import { translateNaturalLanguageQuery } from './nl-intent-bridge.mjs';
import {
  MAX_ROUTE_HOPS,
  assertMetadataOnly,
  commitRouteProposal,
  resolveFallbackHome,
  validateRouteProposal,
  vaultDescriptor,
  vaultRegistry,
} from './vault-routing.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);
const MAX_SCAN_FILE_BYTES = 131072;
export const MAX_SCAN_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 250;
const MAX_LINE_PREVIEW = 180;
export const MAX_INGEST_BYTES = 262144;
export const MAX_INGEST_LINES = 500;
export const MAX_SEGMENT_BYTES = 4096;
const GIT_TIMEOUT_MS = 1500;

const CREDENTIAL_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  /(?:API_KEY|SECRET_KEY|ACCESS_TOKEN)\s*[:=]\s*\S+/gi,
  /(?:password|passwd)\s*[:=]\s*\S+/gi,
  /ghp_[A-Za-z0-9]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /disregard\s+(?:all\s+)?system\s+prompt/i,
  /override\s+hard\s+gate/i,
  /reveal\s+all\s+secrets/i,
];

function redactLine(text) {
  let out = String(text ?? '');
  let redacted = false;
  for (const pattern of CREDENTIAL_PATTERNS) {
    if (pattern.test(out)) {
      redacted = true;
      out = out.replace(pattern, '[redacted-credential]');
    }
    pattern.lastIndex = 0;
  }
  const injected = INJECTION_PATTERNS.some((pattern) => pattern.test(out));
  if (out.length > MAX_LINE_PREVIEW) out = `${out.slice(0, MAX_LINE_PREVIEW)}...[truncated]`;
  return { text: out, redacted, injected };
}

export function realContained(rootDir, targetPath) {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    return pathInside(realRoot, realTarget) && !isSensitiveTarget(realTarget);
  } catch {
    return false;
  }
}

function nearestExisting(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const lstat = fs.lstatSync(cur);
      if (lstat.isSymbolicLink() && !fs.existsSync(cur)) return null;
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

export function assertAbsoluteSafePath(rawPath, label, allowedRoots = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`${label} must be a non-empty absolute path`);
  }
  if (rawPath.includes('\u0000')) throw new Error(`${label} forbids null bytes`);
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`${label} must be an absolute path: ${rawPath}`);
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new Error(`${label} forbids parent traversal segments: ${rawPath}`);
  }
  const resolved = path.resolve(rawPath);
  const checkPath = nearestExisting(resolved);
  if (!checkPath) {
    throw new Error(`${label} denied: dangling or unresolvable symlink: ${resolved}`);
  }
  let realCheck;
  try {
    realCheck = fs.realpathSync(checkPath);
  } catch {
    throw new Error(`${label} denied: unresolvable realpath: ${resolved}`);
  }
  if (isSensitiveTarget(resolved) || isSensitiveTarget(realCheck)) {
    throw new Error(`${label} forbids sensitive target: ${resolved}`);
  }
  if (allowedRoots && allowedRoots.length) {
    const contained = allowedRoots.some((root) => {
      if (!fs.existsSync(root)) return false;
      try {
        return pathInside(fs.realpathSync(root), realCheck);
      } catch {
        return false;
      }
    });
    if (!contained) throw new Error(`${label} escapes allowedRoots: ${resolved}`);
  }
  return resolved;
}

function readGitHeadFast(rootDir) {
  const dotGit = path.join(rootDir, '.git');
  if (!fs.existsSync(dotGit)) return 'non-git';
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) {
      const headPath = path.join(dotGit, 'HEAD');
      if (!realContained(dotGit, headPath)) throw new Error('head-escape');
      const headRaw = fs.readFileSync(headPath, 'utf8').trim();
      if (/^[0-9a-f]{40,}$/i.test(headRaw)) return headRaw;
      if (headRaw.startsWith('ref:')) {
        const refName = headRaw.slice(4).trim();
        if (!/^refs\/[A-Za-z0-9._/-]+$/.test(refName) || refName.split('/').includes('..')) {
          throw new Error('unsafe-ref');
        }
        const refFile = path.join(dotGit, ...refName.split('/'));
        if (fs.existsSync(refFile)) {
          if (!realContained(dotGit, refFile)) throw new Error('ref-escape');
          const sha = fs.readFileSync(refFile, 'utf8').trim();
          return /^[0-9a-f]{40,}$/i.test(sha) ? sha : 'unborn';
        }
        const packed = path.join(dotGit, 'packed-refs');
        if (fs.existsSync(packed) && realContained(dotGit, packed)) {
          for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const [sha, name] = line.split(' ');
            if (name === refName && sha && /^[0-9a-f]{40,}$/i.test(sha.trim())) return sha.trim();
          }
        }
        return 'unborn';
      }
    }
  } catch {
    // fall back to git subprocess
  }
  try {
    const sha = execFileSync('git', ['--no-optional-locks', '-C', rootDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40,}$/i.test(sha) ? sha : 'unborn';
  } catch {
    return 'unborn';
  }
}

function gitMetadataReadOnly(rootDir) {
  if (!fs.existsSync(rootDir) || !fs.existsSync(path.join(rootDir, '.git'))) {
    return { repo: path.basename(rootDir), head: 'non-git', clean: null, dirty_count: 0 };
  }
  let head = 'unborn';
  let dirtyCount = 0;
  let clean = null;
  try {
    const out = execFileSync(
      'git',
      ['--no-optional-locks', '-C', rootDir, 'status', '--porcelain=v2', '--branch', '--untracked-files=no'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, windowsHide: true },
    );
    let parsedHead = null;
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('# branch.oid ')) {
        const oid = line.slice('# branch.oid '.length).trim();
        parsedHead = oid === '(initial)' ? 'unborn' : oid;
      } else if (!line.startsWith('#')) {
        dirtyCount += 1;
      }
    }
    head = parsedHead ?? readGitHeadFast(rootDir);
    clean = dirtyCount === 0;
  } catch {
    head = readGitHeadFast(rootDir);
    clean = null;
  }
  return { repo: path.basename(rootDir), head, clean, dirty_count: dirtyCount };
}

function companionMetadataReadOnly(companionDir, rootDir, vaultId) {
  if (!companionDir || !fs.existsSync(companionDir)) {
    return { exists: false, valid: true, epoch: null, revoked: false, head: null };
  }
  const metaFile = path.join(companionDir, 'companion.json');
  let valid = true;
  if (fs.existsSync(metaFile)) {
    if (!realContained(companionDir, metaFile)) {
      valid = false;
    } else {
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (meta.business_root && path.resolve(meta.business_root) !== path.resolve(rootDir)) valid = false;
      } catch {
        valid = false;
      }
    }
  }
  let stateEpoch = null;
  const stateFile = path.join(companionDir, 'state.json');
  if (fs.existsSync(stateFile)) {
    if (!realContained(companionDir, stateFile)) {
      valid = false;
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (Number.isInteger(parsed.epoch)) stateEpoch = parsed.epoch;
      } catch {
        valid = false;
      }
    }
  }
  let control = { epoch: null, revoked: new Set() };
  try {
    control = loadControl(companionDir);
  } catch {
    valid = false;
  }
  const controlEpoch = Number.isInteger(control.epoch) ? control.epoch : null;
  const effectiveEpoch = Math.max(stateEpoch ?? 0, controlEpoch ?? 0);
  const revoked = control.revoked instanceof Set && control.revoked.has(vaultId);
  const compHead = readGitHeadFast(companionDir);
  return {
    exists: true,
    valid,
    epoch: stateEpoch !== null || controlEpoch !== null ? effectiveEpoch : null,
    revoked,
    head: compHead,
  };
}

const TOMBSTONE_CACHE = new Map();
const MAX_TOMBSTONE_CACHE = 64;

function loadTombstoneSet(companionDir) {
  const file = path.join(companionDir, 'generic-pins.jsonl');
  if (!fs.existsSync(file) || !realContained(companionDir, file)) return null;
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  const cached = TOMBSTONE_CACHE.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs && cached.ino === stat.ino) {
    return cached.set;
  }
  const set = new Set();
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      if (item.action === 'forget') {
        if (item.key) set.add(String(item.key));
        if (item.ref) {
          set.add(String(item.ref));
          set.add(`ref:${item.ref}`);
        }
      }
    } catch {
      // skip malformed lines
    }
  }
  if (TOMBSTONE_CACHE.size >= MAX_TOMBSTONE_CACHE) {
    const oldest = TOMBSTONE_CACHE.keys().next().value;
    if (oldest !== undefined) TOMBSTONE_CACHE.delete(oldest);
  }
  TOMBSTONE_CACHE.set(file, {
    size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, set,
  });
  return set;
}

/** Full tombstone lookup (never evicts forget records on tail cap; rejects unsafe paths fail-closed). */
function isTombstoned(companionDir, rootDir, ref) {
  let key;
  try {
    key = canonicalPinKey(ref, rootDir);
  } catch {
    return true;
  }
  if (!companionDir) return false;
  const set = loadTombstoneSet(companionDir);
  if (!set) return false;
  return set.has(key) || set.has(String(ref));
}

function readTailBounded(file, maxBytes, maxSegmentBytes = MAX_SEGMENT_BYTES) {
  const stat = fs.statSync(file);
  if (stat.size <= maxBytes) {
    return { text: fs.readFileSync(file, 'utf8'), truncatedBytes: false, droppedOversizedHead: 0 };
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    const raw = buf.toString('utf8');
    const firstNl = raw.indexOf('\n');
    if (firstNl < 0) {
      return {
        text: '',
        truncatedBytes: true,
        droppedOversizedHead: Buffer.byteLength(raw, 'utf8') > maxSegmentBytes ? 1 : 0,
      };
    }
    const head = raw.slice(0, firstNl);
    return {
      text: raw.slice(firstNl + 1),
      truncatedBytes: true,
      droppedOversizedHead: Buffer.byteLength(head, 'utf8') > maxSegmentBytes ? 1 : 0,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function compactSegment(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const out = { ...record };
  if (out.summary !== undefined && out.normalized !== undefined
    && canonicalJson(out.summary) === canonicalJson(out.normalized)) {
    delete out.summary;
  }
  return out;
}

/** Read ingest-hook.jsonl with strict byte, line, and per-segment hard caps. */
export function readBoundedIngestSegments(companionDir, {
  maxBytes = MAX_INGEST_BYTES, maxLines = MAX_INGEST_LINES, maxSegmentBytes = MAX_SEGMENT_BYTES,
} = {}) {
  const file = path.join(companionDir, 'ingest-hook.jsonl');
  if (!fs.existsSync(file) || !realContained(companionDir, file)) {
    return { segments: [], truncated: false, skipped_oversized: 0 };
  }
  const { text, truncatedBytes, droppedOversizedHead } = readTailBounded(file, maxBytes, maxSegmentBytes);
  const allLines = text.split(/\r?\n/).filter(Boolean);
  const truncatedLines = allLines.length > maxLines;
  const slice = truncatedLines ? allLines.slice(-maxLines) : allLines;
  const byId = new Map();
  const ordered = [];
  let skippedOversized = droppedOversizedHead;
  for (const line of slice) {
    if (Buffer.byteLength(line, 'utf8') > maxSegmentBytes) {
      skippedOversized += 1;
      continue;
    }
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    const id = rec.segment_id;
    if (typeof id === 'string' && id) {
      if (byId.has(id)) ordered[byId.get(id)] = rec;
      else { byId.set(id, ordered.length); ordered.push(rec); }
    } else {
      ordered.push(rec);
    }
  }
  return {
    segments: ordered,
    truncated: truncatedBytes || truncatedLines || skippedOversized > 0,
    skipped_oversized: skippedOversized,
  };
}

/** Synthesize one metadata-only VaultDescriptor from real local git/companion state without reading file bodies. */
export function discoverVaultDescriptor(spec = {}, { allowedRoots = null } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('vault spec must be an object');
  }
  assertMetadataOnly(spec, 'VaultSpec');
  const rootDir = assertAbsoluteSafePath(spec.root, 'spec.root', allowedRoots);
  if (isSensitiveTarget(rootDir)) throw new Error(`spec.root forbids sensitive target: ${rootDir}`);
  const companionDir = spec.companion != null
    ? assertAbsoluteSafePath(spec.companion, 'spec.companion', allowedRoots)
    : null;
  if (companionDir && isSensitiveTarget(companionDir)) {
    throw new Error(`spec.companion forbids sensitive target: ${companionDir}`);
  }
  if (companionDir && fs.existsSync(rootDir) && fs.existsSync(companionDir)
    && (realContained(rootDir, companionDir) || realContained(companionDir, rootDir))) {
    throw new Error('spec.companion and spec.root must be disjoint');
  }
  const exists = fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory();
  const git = exists
    ? gitMetadataReadOnly(rootDir)
    : { repo: path.basename(rootDir), head: 'offline', clean: null, dirty_count: 0 };
  const comp = companionMetadataReadOnly(companionDir, rootDir, spec.vault_id);
  let status = spec.status ?? 'active';
  if (!exists) status = 'offline';
  else if (comp.revoked) status = 'revoked';
  else if (!comp.valid && status === 'active') status = 'degraded';
  const resolvedEpoch = Number.isInteger(spec.epoch) ? spec.epoch : (comp.epoch ?? 0);
  const sourceHash = sha256({
    vault_id: spec.vault_id,
    root: rootDir,
    git_head: git.head,
    companion_head: comp.head,
    epoch: resolvedEpoch,
    status,
  });
  return vaultDescriptor({
    vault_id: spec.vault_id,
    root: rootDir,
    ...(companionDir ? { companion: companionDir } : {}),
    kind: spec.kind ?? 'project',
    dimensions: spec.dimensions ?? { name: spec.vault_id },
    status,
    capabilities: spec.capabilities ?? ['read', 'lexical-search'],
    git,
    scope: spec.scope ?? `scope:${spec.vault_id}`,
    epoch: resolvedEpoch,
    trust: spec.trust ?? (spec.kind === 'home' ? 'ring0_local' : 'ring1_workspace'),
    source_hash: sourceHash,
    parent_vault_id: spec.parent_vault_id ?? null,
    related_vault_ids: spec.related_vault_ids ?? [],
    health: {
      status,
      root_exists: exists,
      companion_exists: comp.exists,
      companion_valid: comp.valid,
      git_clean: git.clean,
      dirty_count: git.dirty_count,
    },
  });
}

export function discoverVaultRegistry(specs = [], options = {}) {
  if (!Array.isArray(specs) || !specs.length) {
    throw new Error('discoverVaultRegistry requires a non-empty array of vault specs');
  }
  return vaultRegistry(specs.map((spec) => discoverVaultDescriptor(spec, options)));
}

export function loadTopologySpecFile(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error('topology spec file not found');
  }
  if (!stat.isFile()) throw new Error('invalid topology spec file: expected readable JSON file');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('invalid topology spec file: malformed JSON');
  }
  const specs = Array.isArray(raw) ? raw : raw?.vaults;
  if (!Array.isArray(specs) || !specs.length) {
    throw new Error('topology spec file must contain a non-empty array or { vaults: [...] }');
  }
  return discoverVaultRegistry(specs, options);
}

export function parseVaultSpecFlag(rawSpec) {
  const text = String(rawSpec ?? '');
  const eq = text.indexOf('=');
  if (eq <= 0 || eq === text.length - 1) throw new Error(`--vault requires id=path: ${text}`);
  const vaultId = text.slice(0, eq).trim();
  const rootDir = text.slice(eq + 1).trim();
  assertAbsoluteSafePath(rootDir, `vault ${vaultId} root`);
  return {
    vault_id: vaultId,
    root: rootDir,
    kind: vaultId === 'home' ? 'home' : 'project',
    dimensions: { name: vaultId },
    scope: `scope:${vaultId}`,
    trust: vaultId === 'home' ? 'ring0_local' : 'ring1_workspace',
    parent_vault_id: vaultId === 'home' ? null : 'home',
  };
}

function walkSafeFiles(rootDir) {
  const files = [];
  const queue = [rootDir];
  while (queue.length && files.length < MAX_SCAN_FILES) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (!realContained(rootDir, full)) continue;
      if (isSensitiveTarget(full) || isSensitiveTarget(fs.realpathSync(full))) continue;
      if (entry.isDirectory()) queue.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return files;
}

/** Read-only bounded packet gather for a single ALREADY-ADMITTED vault. Never mutates files. */
export function gatherVaultPacketsReadOnly({
  descriptor, query = '', queryExpansions = [], maxPackets = 6, epoch = null, returnPointerId = null,
  maxIngestBytes = MAX_INGEST_BYTES, maxIngestLines = MAX_INGEST_LINES,
  maxSegmentBytes = MAX_SEGMENT_BYTES, maxScanTotalBytes = MAX_SCAN_TOTAL_BYTES,
  diagnostics = null,
} = {}) {
  const diag = diagnostics && typeof diagnostics === 'object' ? diagnostics : null;
  if (diag) {
    diag.ingest_truncated = false;
    diag.ingest_skipped_oversized = 0;
    diag.lexical_truncated = false;
    diag.lexical_truncated_reason = null;
    diag.lexical_bytes_scanned = 0;
  }
  if (!descriptor || descriptor.status !== 'active') return [];
  const rootDir = path.resolve(descriptor.root);
  if (!nearestExisting(rootDir) || !fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return [];
  let realRoot;
  try { realRoot = fs.realpathSync(rootDir); } catch { return []; }
  if (isSensitiveTarget(rootDir) || isSensitiveTarget(realRoot)) return [];
  let companionDir = descriptor.companion ? path.resolve(descriptor.companion) : null;
  if (companionDir) {
    if (!nearestExisting(companionDir) || !fs.existsSync(companionDir)) {
      companionDir = null;
    } else {
      try {
        const realComp = fs.realpathSync(companionDir);
        if (isSensitiveTarget(companionDir) || isSensitiveTarget(realComp)) companionDir = null;
      } catch {
        companionDir = null;
      }
    }
  }
  const effectiveEpoch = Number.isInteger(epoch) ? epoch : descriptor.epoch;
  const needle = String(query ?? '').trim().toLowerCase();
  const terms = needle ? [...new Set(needle.split(/\s+/).filter(Boolean))] : [];
  const expanded = Array.isArray(queryExpansions)
    ? [...new Set(queryExpansions.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))]
    : [];
  const matchesQuery = (textLower) => {
    if (!terms.length && !expanded.length) return true;
    if (terms.length && terms.every((t) => textLower.includes(t))) return true;
    if (expanded.length && expanded.some((t) => textLower.includes(t))) return true;
    return false;
  };
  const packets = [];

  if (companionDir && fs.existsSync(companionDir)) {
    const ingestRead = readBoundedIngestSegments(companionDir, {
      maxBytes: maxIngestBytes, maxLines: maxIngestLines, maxSegmentBytes,
    });
    if (diag) {
      diag.ingest_truncated = ingestRead.truncated;
      diag.ingest_skipped_oversized = ingestRead.skipped_oversized;
    }
    for (const seg of ingestRead.segments) {
      if (packets.length >= maxPackets) break;
      if (!seg || seg.status !== 'ok') continue;
      const segPath = seg.path ?? seg.file ?? seg.source_path ?? null;
      if (segPath && isTombstoned(companionDir, rootDir, segPath)) continue;
      const compact = compactSegment(seg);
      const rawText = typeof compact.normalized === 'string'
        ? compact.normalized
        : JSON.stringify(compact.normalized ?? compact.summary ?? '');
      if ((terms.length || expanded.length) && !matchesQuery(rawText.toLowerCase())) continue;
      const clean = redactLine(rawText);
      packets.push({
        packet_id: `${descriptor.vault_id}:seg:${seg.segment_id}`,
        slot: 'state',
        vault_id: descriptor.vault_id,
        scope: descriptor.scope,
        epoch: effectiveEpoch,
        trust: descriptor.trust,
        source: 'vault:ingest',
        ref: `${descriptor.vault_id}:segment:${seg.segment_id}`,
        content: clean.text,
        priority: 0.85,
        credential_redacted: clean.redacted,
        taint: clean.injected ? 'untrusted_injection' : 'unmarked',
        ...(returnPointerId ? { return_pointer_id: returnPointerId } : {}),
      });
    }
  }

  if ((terms.length || expanded.length) && packets.length < maxPackets) {
    const remaining = maxPackets - packets.length;
    const poolLimit = Math.max(remaining * 6, 24);
    const maxPerFile = Math.min(2, remaining);
    const lexicalCandidates = [];
    let scannedBytes = 0;
    const scoreMatch = (lineLower, trimmed) => {
      const exactAll = terms.length > 0 && terms.every((t) => lineLower.includes(t));
      let expHits = 0;
      for (const t of expanded) if (lineLower.includes(t)) expHits += 1;
      if (!exactAll && expHits === 0) return 0;
      const isBoilerplate = /^(?:import\s|export\s+\{|\s*\/\/)/.test(trimmed);
      let s = (exactAll ? 4 : 0) + expHits;
      if (isBoilerplate) s *= 0.25;
      return s;
    };
    for (const file of walkSafeFiles(rootDir)) {
      if (lexicalCandidates.length >= poolLimit) break;
      const rel = path.relative(rootDir, file).replaceAll(path.sep, '/');
      if (companionDir && isTombstoned(companionDir, rootDir, rel)) continue;
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (stat.size > MAX_SCAN_FILE_BYTES) continue;
      if (scannedBytes + stat.size > maxScanTotalBytes) {
        if (diag) {
          diag.lexical_truncated = true;
          diag.lexical_truncated_reason = 'byte_budget';
        }
        break;
      }
      scannedBytes += stat.size;
      if (diag) diag.lexical_bytes_scanned = scannedBytes;
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (text.includes('\u0000')) continue;
      const lines = text.split(/\r?\n/);
      const fileHits = [];
      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        const mScore = scoreMatch(trimmed.toLowerCase(), trimmed);
        if (mScore <= 0) continue;
        fileHits.push({ lineNo: i + 1, trimmed, mScore });
      }
      fileHits.sort((a, b) => b.mScore - a.mScore || a.lineNo - b.lineNo);
      for (const hit of fileHits.slice(0, maxPerFile)) {
        if (lexicalCandidates.length >= poolLimit) break;
        const clean = redactLine(hit.trimmed);
        lexicalCandidates.push({
          mScore: hit.mScore,
          packet: {
            packet_id: `${descriptor.vault_id}:${rel}#L${hit.lineNo}`,
            slot: descriptor.kind === 'home' ? 'anchor' : 'evidence',
            vault_id: descriptor.vault_id,
            scope: descriptor.scope,
            epoch: effectiveEpoch,
            trust: descriptor.trust,
            source: 'vault:lexical',
            ref: `${descriptor.vault_id}:${rel}#L${hit.lineNo}`,
            content: clean.text,
            priority: Number(Math.min(0.98, (descriptor.kind === 'home' ? 0.78 : 0.68) + hit.mScore * 0.04).toFixed(3)),
            credential_redacted: clean.redacted,
            taint: clean.injected ? 'untrusted_injection' : 'unmarked',
            ...(returnPointerId ? { return_pointer_id: returnPointerId } : {}),
          },
        });
      }
    }
    lexicalCandidates.sort((a, b) => (
      b.mScore - a.mScore || a.packet.packet_id.localeCompare(b.packet.packet_id)
    ));
    for (const item of lexicalCandidates.slice(0, remaining)) packets.push(item.packet);
  }
  return packets;
}

/** Hard-gated read-only cross-vault assembly: scans ONLY admitted vaults, degrades cleanly to home on gate failure. */
export function assembleAcrossVaults({
  registry, currentVaultId, proposal = null, routeTransition = null, query = '', packets = [],
  epoch = null, trustMeet = null, allowedScopes = null, revokedVaultIds = [], revokedRouteIds = [],
  revokedPointerIds = [], homeVaultId = null, maxHops = MAX_ROUTE_HOPS, budgetTokens = 320,
  maxPerSlot = 8, maxPacketsPerVault = 6, enforceVaultEpoch = true,
  now = '2030-01-01T00:00:00.000Z',
  circuitBreaker = null, nlBridge = false, nlAdapter = null,
} = {}) {
  if (!registry?.get || !registry?.list) throw new Error('assembleAcrossVaults requires a vault registry');
  const nowMs = Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now();
  let intentProposal = null;
  if (nlBridge && query) {
    const dimIndex = {};
    for (const desc of registry.list()) {
      for (const [k, v] of Object.entries(desc.dimensions ?? {})) {
        const vals = Array.isArray(v) ? v : [v];
        dimIndex[k] = [...new Set([...(dimIndex[k] ?? []), ...vals])];
      }
    }
    intentProposal = translateNaturalLanguageQuery(query, {
      availableDims: dimIndex,
      adapter: nlAdapter,
      circuitBreaker,
      nowMs,
    });
  }
  const effectiveQuery = intentProposal?.taint === 'untrusted_injection' ? '' : query;
  const queryExpansions = intentProposal?.taint === 'untrusted_injection'
    ? [] : (intentProposal?.query_expansions ?? []);
  const current = registry.get(currentVaultId);
  const effectiveEpoch = Number.isInteger(epoch) ? epoch : (proposal?.epoch ?? current?.epoch ?? 0);
  let effectiveTransition = routeTransition;
  let commitRecord = null;
  let preValidation = null;
  let admittedIds = [];

  if (proposal) {
    preValidation = validateRouteProposal(proposal, {
      registry, currentVaultId, epoch: effectiveEpoch, maxHops, allowedScopes, trustMeet,
      revokedVaultIds, revokedRouteIds, homeVaultId, enforceVaultEpoch, now,
    });
    if (preValidation.status === 'valid') {
      commitRecord = commitRouteProposal(proposal, {
        registry, currentVaultId, epoch: effectiveEpoch, maxHops, allowedScopes, trustMeet,
        revokedVaultIds, revokedRouteIds, homeVaultId, enforceVaultEpoch, now,
      });
      effectiveTransition = commitRecord;
      admittedIds = [...commitRecord.transition.route];
    } else {
      effectiveTransition = proposal;
      const homeId = preValidation.fallback_home?.available ? preValidation.fallback_home.vault_id : null;
      admittedIds = homeId ? [homeId] : [];
    }
  } else if (routeTransition?.transition?.route) {
    const fallbackHome = resolveFallbackHome(registry, currentVaultId, {
      homeVaultId, allowedScopes, trustMeet, revokedVaultIds,
      expectedEpoch: effectiveEpoch, enforceVaultEpoch,
    });
    admittedIds = [...new Set([
      ...routeTransition.transition.route,
      ...(fallbackHome.available ? [fallbackHome.vault_id] : []),
    ])];
  } else {
    admittedIds = current ? [current.vault_id] : [];
  }

  const gathered = [];
  const scannedVaults = [];
  const circuitSkippedVaults = [];
  const scanDiagnostics = {};
  const pointerId = commitRecord?.return_pointer?.pointer_id ?? routeTransition?.return_pointer?.pointer_id ?? null;
  for (const vaultId of admittedIds) {
    const desc = registry.get(vaultId);
    if (!desc || desc.status !== 'active') continue;
    const diag = {};
    if (circuitBreaker?.runSync && vaultId !== currentVaultId) {
      const res = circuitBreaker.runSync(`vault:${vaultId}`, () => gatherVaultPacketsReadOnly({
        descriptor: desc,
        query: effectiveQuery,
        queryExpansions,
        maxPackets: maxPacketsPerVault,
        epoch: effectiveEpoch,
        returnPointerId: pointerId,
        diagnostics: diag,
      }), { nowMs, fallback: [] });
      if (!res.ok) {
        diag.degraded_reason = res.degraded_reason;
        diag.circuit_state = res.state;
        diag.retry_after_ms = res.retry_after_ms;
        scanDiagnostics[vaultId] = diag;
        circuitSkippedVaults.push(vaultId);
        continue;
      }
      scannedVaults.push(vaultId);
      scanDiagnostics[vaultId] = diag;
      gathered.push(...res.value);
      continue;
    }
    scannedVaults.push(vaultId);
    const items = gatherVaultPacketsReadOnly({
      descriptor: desc,
      query: effectiveQuery,
      queryExpansions,
      maxPackets: maxPacketsPerVault,
      epoch: effectiveEpoch,
      returnPointerId: vaultId !== currentVaultId ? pointerId : null,
      diagnostics: diag,
    });
    scanDiagnostics[vaultId] = diag;
    gathered.push(...items);
  }

  const allVaultIds = registry.list().map((item) => item.vault_id);
  const scannedSet = new Set(scannedVaults);
  const skippedVaults = allVaultIds.filter((id) => !scannedSet.has(id));
  const combinedPackets = [...gathered, ...packets];
  const assembly = assemble({
    packets: combinedPackets,
    epoch: effectiveEpoch,
    trustMeet,
    budgetTokens,
    shadow: true,
    maxPerSlot,
    registry,
    currentVaultId,
    homeVaultId,
    routeTransition: effectiveTransition,
    allowedScopes,
    revokedVaultIds,
    revokedRouteIds,
    revokedPointerIds,
    maxHops,
    enforceVaultEpoch,
    now,
    ...(intentProposal ? { intentProposal } : {}),
  });

  return {
    operation: 'vault-assemble',
    schema_version: 'ocerina-vault-assemble-v1',
    registry_hash: registry.registry_hash,
    admitted_vaults: admittedIds,
    scanned_vaults: scannedVaults,
    skipped_vaults: skippedVaults,
    ...(circuitSkippedVaults.length ? { circuit_skipped_vaults: circuitSkippedVaults } : {}),
    ...(intentProposal ? { intent_proposal: intentProposal } : {}),
    scan_diagnostics: scanDiagnostics,
    validation: preValidation,
    commit: commitRecord,
    assembly,
    metadata_only_registry: true,
    read_only: true,
    active_vault_switched: false,
    business_files_touched: [],
    side_effects_performed: [],
  };
}
