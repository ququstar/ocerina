import fs from 'node:fs';
import { sha256, TRUST_RINGS } from './contracts.mjs';
import { rerankAdmissibleCandidates } from './jitrl-scheduler.mjs';

export const VAULT_KINDS = Object.freeze([
  'home', 'project', 'timeline', 'scene', 'task', 'session', 'custom',
]);
export const VAULT_STATUSES = Object.freeze(['active', 'degraded', 'offline', 'revoked']);
export const ROUTE_STATUSES = Object.freeze(['proposal', 'degraded', 'rejected']);
export const MAX_ROUTE_HOPS = 3;
export const MAX_METADATA_DEPTH = 4;

/** Colab Tesla T4 ListNet-fitted zero-dependency routing weights (Top-1 90.9%, 0% gated violations). */
export const ROUTE_SCORE_WEIGHTS = Object.freeze({
  matched_dims_ratio: 26.52,
  matched_dims_count: 28.83,
  all_dims_matched: 30.0,
  kind_matched: 26.34,
  direct_parent_edge: 7.87,
  related_edge: 6.8,
  hop_penalty: -1.31,
  trust_aligned: 8.79,
  health_clean: 16.5,
});

const TRUST_RANK = Object.freeze({
  ring0_local: 4,
  ring0_system: 4,
  ring1_workspace: 3,
  ring2_external: 2,
  ring3_untrusted: 1,
});

const FORBIDDEN_CONTENT_ROOTS = new Set([
  'content', 'body', 'document', 'documents', 'file', 'files', 'chunk', 'chunks',
  'index', 'fulltext', 'rawtext', 'embedding', 'embeddings', 'contentindex',
  'payload', 'text', 'snippet', 'snippets', 'markdown', 'sourcecode', 'rawbody',
]);

const DESCRIPTOR_KEYS = new Set([
  'vault_id', 'root', 'companion', 'kind', 'dimensions', 'status', 'capabilities',
  'git', 'scope', 'epoch', 'trust', 'source_hash', 'parent_vault_id',
  'related_vault_ids', 'health',
]);

const GIT_KEYS = new Set(['repo', 'head', 'clean', 'dirty_count', 'branch']);
const HEALTH_KEYS = new Set([
  'status', 'root_exists', 'companion_exists', 'companion_valid',
  'git_clean', 'dirty_count', 'checked_at', 'reason',
]);

export function trustRank(value) {
  return TRUST_RANK[value] ?? 0;
}

export function isForbiddenContentKey(key) {
  const norm = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return FORBIDDEN_CONTENT_ROOTS.has(norm);
}

export function scopeAllowed(scope, allowedScopes) {
  if (allowedScopes == null) return true;
  const rules = Array.isArray(allowedScopes) ? allowedScopes : [allowedScopes];
  if (!rules.length) return false;
  if (typeof scope !== 'string' || !scope.trim()) return false;
  return rules.some((rule) => {
    if (typeof rule !== 'string' || !rule.trim()) return false;
    if (rule === '*') return true;
    if (rule.endsWith('*')) return scope.startsWith(rule.slice(0, -1));
    return scope === rule;
  });
}

function idSet(value) {
  if (value instanceof Set) return new Set([...value].map(String));
  if (Array.isArray(value)) return new Set(value.map(String));
  return new Set();
}

function required(value, fields, name) {
  for (const field of fields) {
    if (value?.[field] === undefined || value?.[field] === null) {
      throw new Error(`${name} requires ${field}`);
    }
  }
  return value;
}

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function epoch(value, name = 'epoch') {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function isPrimitive(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

/** Full-depth case-insensitive metadata-only guard; nesting overflow throws instead of silently skipping. */
export function assertMetadataOnly(value, name, maxDepth = MAX_METADATA_DEPTH, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error(`${name} is metadata-only and forbids circular references`);
  if (depth > maxDepth) {
    throw new Error(`${name} exceeds metadata-only nesting depth limit (${maxDepth})`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertMetadataOnly(item, `${name}[${idx}]`, maxDepth, depth + 1, seen));
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (isForbiddenContentKey(key)) {
        throw new Error(`${name} is metadata-only and forbids content field: ${key}`);
      }
      assertMetadataOnly(item, `${name}.${key}`, maxDepth, depth + 1, seen);
    }
  }
  seen.delete(value);
}

function hasForbiddenContent(value, maxDepth = MAX_METADATA_DEPTH) {
  try {
    assertMetadataOnly(value, 'proposal', maxDepth);
    return false;
  } catch {
    return true;
  }
}

function dimensions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('VaultDescriptor dimensions must be an object');
  }
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries.map(([key, item]) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`VaultDescriptor.dimensions forbids prototype key: ${key}`);
    }
    if (isForbiddenContentKey(key)) {
      throw new Error(`VaultDescriptor.dimensions is metadata-only and forbids content field: ${key}`);
    }
    if (Array.isArray(item)) {
      const unique = [...new Set(item.map((entry) => {
        if (!isPrimitive(entry) || entry === null) {
          throw new Error(`dimensions.${key} items must be primitives`);
        }
        return text(String(entry), `dimensions.${key}`);
      }))];
      return [key, unique.sort()];
    }
    if (!isPrimitive(item) || item === null) {
      throw new Error(`dimensions.${key} must be a primitive or array of primitives`);
    }
    return [key, text(String(item), `dimensions.${key}`)];
  }));
}

function shallowMetadataObject(raw, allowedKeys, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (isForbiddenContentKey(key)) {
      throw new Error(`${label} is metadata-only and forbids content field: ${key}`);
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} forbids unknown field: ${key}`);
    }
    if (!isPrimitive(val)) {
      throw new Error(`${label}.${key} must be a primitive metadata value`);
    }
    out[key] = val;
  }
  return out;
}

function stringList(value, name) {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return [...new Set(value.map((item) => {
    if (typeof item !== 'string') throw new Error(`${name} must contain strings`);
    return text(item, name);
  }))].sort();
}

/** Metadata only. Content stays inside each independent companion repository. */
export function vaultDescriptor(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('VaultDescriptor must be an object');
  }
  assertMetadataOnly(raw, 'VaultDescriptor');
  for (const key of Object.keys(raw)) {
    if (!DESCRIPTOR_KEYS.has(key)) {
      throw new Error(`VaultDescriptor forbids unknown field: ${key}`);
    }
  }
  required(
    raw,
    [
      'vault_id', 'root', 'kind', 'dimensions', 'status', 'capabilities',
      'git', 'scope', 'epoch', 'trust', 'source_hash',
    ],
    'VaultDescriptor',
  );
  const kind = text(raw.kind, 'VaultDescriptor kind');
  if (!VAULT_KINDS.includes(kind)) throw new Error(`invalid vault kind: ${kind}`);
  const status = text(raw.status, 'VaultDescriptor status');
  if (!VAULT_STATUSES.includes(status)) throw new Error(`invalid vault status: ${status}`);
  if (!TRUST_RINGS.includes(raw.trust)) throw new Error(`invalid vault trust: ${raw.trust}`);
  const git = shallowMetadataObject(raw.git, GIT_KEYS, 'VaultDescriptor.git');
  git.head = text(git.head, 'VaultDescriptor git.head');
  const health = raw.health == null
    ? { status }
    : shallowMetadataObject(raw.health, HEALTH_KEYS, 'VaultDescriptor.health');
  const vaultId = text(raw.vault_id, 'VaultDescriptor vault_id');
  const parentId = raw.parent_vault_id == null
    ? null
    : text(raw.parent_vault_id, 'VaultDescriptor parent_vault_id');
  const relatedIds = raw.related_vault_ids == null
    ? []
    : stringList(raw.related_vault_ids, 'VaultDescriptor related_vault_ids');
  if (parentId === vaultId || relatedIds.includes(vaultId)) {
    throw new Error(`self-referential vault link: ${vaultId}`);
  }
  const companion = raw.companion == null ? undefined : text(raw.companion, 'VaultDescriptor companion');
  return {
    vault_id: vaultId,
    root: text(raw.root, 'VaultDescriptor root'),
    ...(companion !== undefined ? { companion } : {}),
    kind,
    dimensions: dimensions(raw.dimensions),
    status,
    capabilities: stringList(raw.capabilities, 'VaultDescriptor capabilities'),
    git,
    scope: text(raw.scope, 'VaultDescriptor scope'),
    epoch: epoch(raw.epoch),
    trust: raw.trust,
    source_hash: text(raw.source_hash, 'VaultDescriptor source_hash'),
    parent_vault_id: parentId,
    related_vault_ids: relatedIds,
    health,
  };
}

export function isConnectedEdge(registry, aId, bId) {
  if (!registry?.get || aId === bId) return false;
  const a = registry.get(aId);
  const b = registry.get(bId);
  if (!a || !b) return false;
  return a.parent_vault_id === bId
    || b.parent_vault_id === aId
    || a.related_vault_ids.includes(bId)
    || b.related_vault_ids.includes(aId);
}

export function vaultRegistry(raw = []) {
  if (!Array.isArray(raw)) throw new Error('vaultRegistry requires an array');
  const descriptors = raw.map(vaultDescriptor);
  const ids = new Set();
  for (const descriptor of descriptors) {
    if (ids.has(descriptor.vault_id)) {
      throw new Error(`duplicate vault_id: ${descriptor.vault_id}`);
    }
    ids.add(descriptor.vault_id);
  }
  for (const descriptor of descriptors) {
    if (descriptor.parent_vault_id && !ids.has(descriptor.parent_vault_id)) {
      throw new Error(`unknown parent vault: ${descriptor.parent_vault_id}`);
    }
    for (const related of descriptor.related_vault_ids) {
      if (!ids.has(related)) throw new Error(`unknown related vault: ${related}`);
    }
  }
  const ordered = [...descriptors].sort((a, b) => a.vault_id.localeCompare(b.vault_id));
  const byId = new Map(ordered.map((item) => [item.vault_id, item]));
  const adj = new Map(ordered.map((item) => [item.vault_id, new Set()]));
  for (const item of ordered) {
    if (item.parent_vault_id) {
      adj.get(item.vault_id).add(item.parent_vault_id);
      adj.get(item.parent_vault_id).add(item.vault_id);
    }
    for (const rel of item.related_vault_ids) {
      if (rel === item.vault_id) continue;
      adj.get(item.vault_id).add(rel);
      adj.get(rel).add(item.vault_id);
    }
  }
  const sortedAdj = new Map(
    [...adj.entries()].map(([id, links]) => [id, Object.freeze([...links].sort((a, b) => a.localeCompare(b)))]),
  );
  return {
    schema_version: 'ocerina-vault-registry-v1',
    count: ordered.length,
    descriptors: ordered,
    registry_hash: sha256(ordered),
    get(vaultId) { return byId.get(vaultId) ?? null; },
    list() { return [...ordered]; },
    neighbors(vaultId) {
      return sortedAdj.get(vaultId) ?? [];
    },
    home(homeVaultId = null) {
      if (homeVaultId) return byId.get(homeVaultId) ?? null;
      const explicit = byId.get('home');
      if (explicit && explicit.kind === 'home') return explicit;
      return ordered.find((item) => item.kind === 'home') ?? explicit ?? null;
    },
    filter({ kind = null, status = null, scope = null, allowedScopes = null, trustMeet = null } = {}) {
      const minTrust = trustMeet ? trustRank(trustMeet) : 0;
      const scopes = allowedScopes ?? (scope ? [scope] : null);
      return ordered.filter((item) => {
        if (kind && item.kind !== kind) return false;
        if (status && item.status !== status) return false;
        if (scopes && !scopeAllowed(item.scope, scopes)) return false;
        if (minTrust && trustRank(item.trust) < minTrust) return false;
        return true;
      });
    },
  };
}

export function loadVaultRegistry(filePath) {
  const target = text(filePath, 'registry file path');
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error('registry file not found');
  }
  if (!stat.isFile()) throw new Error('invalid registry file: expected readable JSON file');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    throw new Error('invalid registry file: malformed JSON');
  }
  if (Array.isArray(raw)) return vaultRegistry(raw);
  if (raw && typeof raw === 'object' && Array.isArray(raw.descriptors)) {
    assertMetadataOnly(raw, 'VaultRegistryFile', MAX_METADATA_DEPTH + 1);
    return vaultRegistry(raw.descriptors);
  }
  throw new Error('vault registry file must contain a JSON array or { descriptors: [...] }');
}

function vaultGateFailure(vault, {
  allowedScopes = null, trustMeet = null, revokedVaults = new Set(),
  expectedEpoch = null, enforceVaultEpoch = false,
} = {}) {
  if (!vault) return 'unknown-vault';
  if (vault.status === 'revoked' || revokedVaults.has(vault.vault_id)) return 'vault-revoked';
  if (vault.status !== 'active') return 'target-unavailable';
  if (allowedScopes && !scopeAllowed(vault.scope, allowedScopes)) return 'scope-denied';
  if (trustMeet && trustRank(vault.trust) < trustRank(trustMeet)) return 'trust-below-meet';
  if (enforceVaultEpoch && expectedEpoch != null && vault.epoch !== expectedEpoch) {
    return vault.epoch < expectedEpoch ? 'vault-stale-epoch' : 'vault-future-epoch';
  }
  return null;
}

export function findShortestActivePath(registry, fromVaultId, toVaultId, {
  maxHops = MAX_ROUTE_HOPS, allowedScopes = null, trustMeet = null,
  revokedVaultIds = [], expectedEpoch = null, enforceVaultEpoch = false,
} = {}) {
  if (!registry?.get) return { path: null, reason: 'registry-required' };
  const start = registry.get(fromVaultId);
  const goal = registry.get(toVaultId);
  if (!start || !goal) return { path: null, reason: 'unknown-vault' };
  if (fromVaultId === toVaultId) return { path: [fromVaultId], reason: null };
  const revokedVaults = idSet(revokedVaultIds);
  const goalFailure = vaultGateFailure(goal, {
    allowedScopes, trustMeet, revokedVaults, expectedEpoch, enforceVaultEpoch,
  });
  if (goalFailure) return { path: null, reason: goalFailure };
  const hopCap = Number.isInteger(maxHops) ? Math.min(MAX_ROUTE_HOPS, Math.max(1, maxHops)) : MAX_ROUTE_HOPS;
  const visited = new Set([fromVaultId]);
  const queue = [[fromVaultId]];
  let exceededPath = null;
  while (queue.length) {
    const currentPath = queue.shift();
    const lastId = currentPath[currentPath.length - 1];
    const nextIds = registry.neighbors ? registry.neighbors(lastId) : registry.list()
      .filter((item) => isConnectedEdge(registry, lastId, item.vault_id))
      .map((item) => item.vault_id);
    for (const nextId of nextIds) {
      if (visited.has(nextId)) continue;
      const nextVault = registry.get(nextId);
      const failure = vaultGateFailure(nextVault, {
        allowedScopes, trustMeet, revokedVaults, expectedEpoch, enforceVaultEpoch,
      });
      if (failure) continue;
      const candidatePath = [...currentPath, nextId];
      if (nextId === toVaultId) {
        if (candidatePath.length - 1 <= hopCap) return { path: candidatePath, reason: null };
        if (!exceededPath) exceededPath = candidatePath;
        continue;
      }
      if (candidatePath.length - 1 < MAX_ROUTE_HOPS + 2) {
        visited.add(nextId);
        queue.push(candidatePath);
      }
    }
  }
  return { path: null, reason: exceededPath ? 'max-hops-exceeded' : 'target-unreachable' };
}

export function resolveFallbackHome(registry, currentVaultId, {
  homeVaultId = null, allowedScopes = null, trustMeet = null, revokedVaultIds = [],
  expectedEpoch = null, enforceVaultEpoch = false,
} = {}) {
  if (!registry?.get) return { vault_id: null, available: false, reason: 'registry-required' };
  const home = registry.home
    ? registry.home(homeVaultId)
    : registry.list().find((item) => (homeVaultId ? item.vault_id === homeVaultId : item.kind === 'home')) ?? null;
  if (!home) return { vault_id: null, available: false, reason: 'home-not-found' };
  const revokedVaults = idSet(revokedVaultIds);
  const failure = vaultGateFailure(home, {
    allowedScopes, trustMeet, revokedVaults, expectedEpoch, enforceVaultEpoch,
  });
  if (failure) return { vault_id: home.vault_id, available: false, reason: failure };
  const alreadyHome = currentVaultId === home.vault_id;
  const pathResult = alreadyHome
    ? { path: [home.vault_id], reason: null }
    : findShortestActivePath(registry, currentVaultId, home.vault_id, {
      maxHops: MAX_ROUTE_HOPS, allowedScopes, trustMeet, revokedVaultIds: revokedVaults,
      expectedEpoch, enforceVaultEpoch,
    });
  return {
    vault_id: home.vault_id,
    available: true,
    already_home: alreadyHome,
    route: pathResult.path ?? [home.vault_id],
    direct_fallback: !pathResult.path,
  };
}

function scoreCandidate(current, candidate, requested, requestedKind, hops) {
  const reqEntries = Object.entries(requested);
  let matchedDims = 0;
  for (const [key, value] of reqEntries) {
    const actual = candidate.dimensions[key];
    const match = Array.isArray(actual)
      ? (Array.isArray(value) ? value.every((entry) => actual.includes(entry)) : actual.includes(value))
      : actual === value;
    if (match) matchedDims += 1;
  }
  const kindMatched = Boolean(requestedKind && candidate.kind === requestedKind);
  if ((reqEntries.length > 0 || requestedKind) && matchedDims === 0 && !kindMatched) return null;
  const ratio = reqEntries.length > 0 ? matchedDims / reqEntries.length : 0;
  const countNorm = Math.min(matchedDims, 4) / 4;
  const allMatched = reqEntries.length > 0 && matchedDims === reqEntries.length ? 1 : 0;
  const parentEdge = candidate.parent_vault_id === current.vault_id ? 1 : 0;
  const relatedEdge = !parentEdge && candidate.related_vault_ids.includes(current.vault_id) ? 1 : 0;
  const hopPen = (hops - 1) / 2;
  const trustAligned = trustRank(candidate.trust) >= trustRank(current.trust) ? 1 : 0;
  const healthClean = candidate.status !== 'active' ? 0
    : (candidate.health?.git_clean === false || candidate.git?.clean === false ? 0.5 : 1);
  const w = ROUTE_SCORE_WEIGHTS;
  const breakdown = {
    matched_dims_ratio: Number((w.matched_dims_ratio * ratio).toFixed(3)),
    matched_dims_count: Number((w.matched_dims_count * countNorm).toFixed(3)),
    all_dims_matched: Number((w.all_dims_matched * allMatched).toFixed(3)),
    kind_matched: Number((w.kind_matched * (kindMatched ? 1 : 0)).toFixed(3)),
    direct_parent_edge: Number((w.direct_parent_edge * parentEdge).toFixed(3)),
    related_edge: Number((w.related_edge * relatedEdge).toFixed(3)),
    hop_penalty: Number((w.hop_penalty * hopPen).toFixed(3)),
    trust_aligned: Number((w.trust_aligned * trustAligned).toFixed(3)),
    health_clean: Number((w.health_clean * healthClean).toFixed(3)),
  };
  const total = Number(Object.values(breakdown).reduce((sum, x) => sum + x, 0).toFixed(3));
  return { score: total, breakdown };
}

function proposalBody(raw) {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'proposal_hash'));
}

/** Deterministically rank metadata candidates (1-3 hops). It never changes the active vault. */
export function proposeRoute({
  registry, currentVaultId, dimensions: requestedDimensions = {}, kind = null, reason = '',
  epoch: expectedEpoch = null, maxHops = MAX_ROUTE_HOPS, allowedScopes = null, trustMeet = null,
  revokedVaultIds = [], homeVaultId = null, enforceVaultEpoch = false,
  expiresAt = null, now = '2030-01-01T00:00:00.000Z',
  jitrlEvents = null, jitrlConfig = null, behavioralGate = null, jitrlStateKey = null,
} = {}) {
  if (!registry?.get || !registry?.list) throw new Error('proposeRoute requires a vault registry');
  const current = registry.get(text(currentVaultId, 'currentVaultId'));
  if (!current) throw new Error(`current vault not found: ${currentVaultId}`);
  if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > MAX_ROUTE_HOPS) {
    throw new Error('maxHops must be an integer from 1 to 3');
  }
  const requested = dimensions(requestedDimensions);
  const revokedVaults = idSet(revokedVaultIds);
  const effectiveEpoch = expectedEpoch == null ? current.epoch : epoch(expectedEpoch, 'expectedEpoch');
  const fallbackHome = resolveFallbackHome(registry, current.vault_id, {
    homeVaultId, allowedScopes, trustMeet, revokedVaultIds: revokedVaults,
    expectedEpoch: effectiveEpoch, enforceVaultEpoch,
  });
  const degradedReasons = [];
  if (current.status === 'revoked' || revokedVaults.has(current.vault_id)) {
    degradedReasons.push('current-vault-revoked');
  } else if (current.status !== 'active') {
    degradedReasons.push('current-vault-unavailable');
  }
  const candidates = [];
  const rejectedCandidates = [];
  if (!degradedReasons.length) {
    for (const candidate of registry.list()) {
      if (candidate.vault_id === current.vault_id) continue;
      const failure = vaultGateFailure(candidate, {
        allowedScopes, trustMeet, revokedVaults,
        expectedEpoch: effectiveEpoch, enforceVaultEpoch,
      });
      if (failure) {
        rejectedCandidates.push({ vault_id: candidate.vault_id, reason: failure });
        continue;
      }
      const pathResult = findShortestActivePath(registry, current.vault_id, candidate.vault_id, {
        maxHops, allowedScopes, trustMeet, revokedVaultIds: revokedVaults,
        expectedEpoch: effectiveEpoch, enforceVaultEpoch,
      });
      if (!pathResult.path) {
        rejectedCandidates.push({ vault_id: candidate.vault_id, reason: pathResult.reason });
        continue;
      }
      const hops = pathResult.path.length - 1;
      const scored = scoreCandidate(current, candidate, requested, kind, hops);
      if (scored === null) {
        rejectedCandidates.push({ vault_id: candidate.vault_id, reason: 'no-dimension-match' });
        continue;
      }
      candidates.push({
        vault_id: candidate.vault_id,
        kind: candidate.kind,
        status: candidate.status,
        scope: candidate.scope,
        trust: candidate.trust,
        hops,
        route: pathResult.path,
        score: scored.score,
        score_breakdown: scored.breakdown,
        reasons: [],
      });
    }
  }
  candidates.sort((a, b) => (
    b.score - a.score || a.hops - b.hops || a.vault_id.localeCompare(b.vault_id)
  ));
  let finalCandidates = candidates;
  let jitrlApplied = false;
  if (Array.isArray(jitrlEvents) && candidates.length) {
    const nowMs = Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now();
    const stateKey = jitrlStateKey ?? `from:${current.vault_id}|kind:${kind ?? 'any'}`;
    const reranked = rerankAdmissibleCandidates(candidates, {
      stateKey,
      events: jitrlEvents,
      nowMs,
      config: jitrlConfig ?? {},
      behavioralGate,
    });
    finalCandidates = reranked.candidates;
    jitrlApplied = true;
  }
  const selected = finalCandidates[0] ?? null;
  if (!selected && !degradedReasons.length) degradedReasons.push('no-eligible-candidate');
  const status = selected ? 'proposal' : 'degraded';
  const route = selected ? [...selected.route] : [current.vault_id];
  const proposal = {
    schema_version: 'ocerina-route-proposal-v1',
    proposal_id: `route_${sha256({
      current: current.vault_id, requested, kind, expectedEpoch, maxHops,
      allowedScopes, trustMeet, registry: registry.registry_hash,
    }).slice(0, 16)}`,
    current_vault_id: current.vault_id,
    target_vault_id: selected?.vault_id ?? null,
    route,
    hops: route.length - 1,
    requested_dimensions: requested,
    requested_kind: kind,
    reason: String(reason),
    max_hops: maxHops,
    epoch: effectiveEpoch,
    status,
    candidates: finalCandidates,
    rejected_candidates: rejectedCandidates,
    degraded_reasons: degradedReasons,
    degraded_to_home: status === 'degraded' && Boolean(fallbackHome.available),
    fallback_home: fallbackHome,
    generated_at: now,
    expires_at: expiresAt,
    permissions: [],
    side_effects: [],
    read_only: true,
    active_vault_switched: false,
    ...(jitrlApplied ? { jitrl_applied: true } : {}),
    registry_hash: registry.registry_hash,
  };
  return { ...proposal, proposal_hash: sha256(proposal) };
}

/** Normalize a model or heuristic reference-only route suggestion before hard-gate validation. */
export function normalizeReferenceProposal({
  registry, currentVaultId, route, reason = '', epoch: proposalEpoch = 0,
  maxHops = MAX_ROUTE_HOPS, source = 'heuristic', expiresAt = null,
  now = '2030-01-01T00:00:00.000Z',
} = {}) {
  assertMetadataOnly({ currentVaultId, route, reason, source }, 'ReferenceProposal');
  if (!registry?.registry_hash) throw new Error('normalizeReferenceProposal requires a vault registry');
  if (!Array.isArray(route) || route.length < 1) throw new Error('route must be a non-empty array');
  const normalizedRoute = route.map((item) => text(String(item), 'route entry'));
  const target = normalizedRoute.length > 1 ? normalizedRoute[normalizedRoute.length - 1] : null;
  const proposal = {
    schema_version: 'ocerina-route-proposal-v1',
    proposal_id: `route_${sha256({
      current: currentVaultId, route: normalizedRoute, proposalEpoch, source, registry: registry.registry_hash,
    }).slice(0, 16)}`,
    current_vault_id: text(currentVaultId, 'currentVaultId'),
    target_vault_id: target,
    route: normalizedRoute,
    hops: normalizedRoute.length - 1,
    requested_dimensions: {},
    requested_kind: null,
    reason: String(reason),
    source: text(source, 'source'),
    max_hops: maxHops,
    epoch: epoch(proposalEpoch, 'epoch'),
    status: target ? 'proposal' : 'degraded',
    candidates: [],
    generated_at: now,
    expires_at: expiresAt,
    permissions: [],
    side_effects: [],
    read_only: true,
    active_vault_switched: false,
    registry_hash: registry.registry_hash,
  };
  return { ...proposal, proposal_hash: sha256(proposal) };
}

export function validateRouteProposal(
  proposal,
  {
    registry, currentVaultId, epoch: expectedEpoch, maxHops = MAX_ROUTE_HOPS,
    allowedScopes = null, trustMeet = null, revokedVaultIds = [], revokedRouteIds = [],
    homeVaultId = null, enforceTopology = true, enforceVaultEpoch = true,
    now = '2030-01-01T00:00:00.000Z',
  } = {},
) {
  const reasons = [];
  const revokedVaults = idSet(revokedVaultIds);
  const revokedRoutes = idSet(revokedRouteIds);
  try {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      reasons.push('invalid-proposal');
    } else {
      if (proposal.proposal_hash !== sha256(proposalBody(proposal))) reasons.push('hash-mismatch');
      if (proposal.read_only !== true
        || !Array.isArray(proposal.permissions) || proposal.permissions.length > 0
        || !Array.isArray(proposal.side_effects) || proposal.side_effects.length > 0
        || hasForbiddenContent(proposal, MAX_METADATA_DEPTH + 1)) {
        reasons.push('reference-only-violation');
      }
      if (proposal.status !== undefined && proposal.status !== 'proposal') {
        reasons.push(`proposal-status-${proposal.status}`);
      }
      if (proposal.proposal_id && revokedRoutes.has(proposal.proposal_id)) {
        reasons.push('route-revoked');
      }
      if (!registry?.get) reasons.push('registry-required');
      else if (typeof proposal.registry_hash !== 'string' || proposal.registry_hash !== registry.registry_hash) {
        reasons.push('registry-hash-mismatch');
      }
      if (currentVaultId !== undefined && proposal.current_vault_id !== currentVaultId) {
        reasons.push('current-vault-mismatch');
      }
      if (expectedEpoch !== undefined && proposal.epoch !== expectedEpoch) {
        reasons.push(proposal.epoch < expectedEpoch ? 'old-epoch' : 'future-epoch');
      }
      const route = proposal.route;
      const cap = Math.min(
        MAX_ROUTE_HOPS,
        Number.isInteger(maxHops) ? maxHops : MAX_ROUTE_HOPS,
        Number.isInteger(proposal.max_hops) ? proposal.max_hops : MAX_ROUTE_HOPS,
      );
      if (!Array.isArray(route) || route.length < 1) {
        reasons.push('invalid-route');
      } else {
        if (route[0] !== proposal.current_vault_id) reasons.push('invalid-route-origin');
        if (route.length > 1 && proposal.target_vault_id !== route[route.length - 1]) {
          reasons.push('target-route-mismatch');
        } else if (route.length === 1 && proposal.target_vault_id != null && proposal.target_vault_id !== route[0]) {
          reasons.push('target-route-mismatch');
        }
        if (proposal.hops !== undefined && proposal.hops !== route.length - 1) {
          reasons.push('hops-mismatch');
        }
        if (new Set(route).size !== route.length) reasons.push('route-loop');
        if (route.length - 1 > cap || (Number.isInteger(proposal.max_hops) && proposal.max_hops > MAX_ROUTE_HOPS)) {
          reasons.push('max-hops-exceeded');
        }
        if (registry?.get) {
          for (let i = 0; i < route.length; i += 1) {
            const vault = registry.get(route[i]);
            if (!vault) {
              reasons.push('unknown-vault');
              continue;
            }
            if (vault.status === 'revoked' || revokedVaults.has(vault.vault_id)) {
              reasons.push('vault-revoked');
            } else if (i > 0 && vault.status !== 'active') {
              reasons.push('target-unavailable');
            } else if (i === 0 && vault.status === 'offline') {
              reasons.push('current-vault-unavailable');
            }
            if (i > 0) {
              if (allowedScopes && !scopeAllowed(vault.scope, allowedScopes)) {
                reasons.push('scope-denied');
              }
              if (trustMeet && trustRank(vault.trust) < trustRank(trustMeet)) {
                reasons.push('trust-below-meet');
              }
              if (enforceVaultEpoch && expectedEpoch !== undefined && vault.epoch !== expectedEpoch) {
                reasons.push(vault.epoch < expectedEpoch ? 'vault-stale-epoch' : 'vault-future-epoch');
              }
              if (enforceTopology && !isConnectedEdge(registry, route[i - 1], route[i])) {
                reasons.push('disconnected-hop');
              }
            }
          }
        }
      }
    }
  } catch (error) {
    reasons.push(`invalid:${error.message}`);
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) reasons.push('invalid-now');
  if (proposal?.generated_at) {
    const genMs = Date.parse(proposal.generated_at);
    if (!Number.isFinite(genMs)) reasons.push('invalid-generated-at');
    else if (Number.isFinite(nowMs) && nowMs < genMs) reasons.push('future-proposal');
  }
  if (proposal?.expires_at != null) {
    const expMs = Date.parse(proposal.expires_at);
    if (!Number.isFinite(expMs)) reasons.push('invalid-expires-at');
    else if (Number.isFinite(nowMs) && nowMs >= expMs) reasons.push('expired-proposal');
  }
  const uniqueReasons = [...new Set(reasons)];
  const fallbackHome = registry?.get
    ? resolveFallbackHome(registry, currentVaultId ?? proposal?.current_vault_id ?? '', {
      homeVaultId, allowedScopes, trustMeet, revokedVaultIds: revokedVaults,
      expectedEpoch: expectedEpoch ?? proposal?.epoch ?? null, enforceVaultEpoch,
    })
    : { vault_id: null, available: false, reason: 'registry-required' };
  const status = uniqueReasons.length
    ? (uniqueReasons.includes('hash-mismatch') ? 'hash_mismatch' : 'rejected')
    : 'valid';
  return {
    status,
    proposal_id: proposal?.proposal_id,
    proposal_hash: proposal?.proposal_hash,
    hops: Array.isArray(proposal?.route) ? Math.max(0, proposal.route.length - 1) : 0,
    reasons: uniqueReasons,
    fallback_home: fallbackHome,
    degrade_to_home: status !== 'valid' && Boolean(fallbackHome.available),
    active_vault_switched: false,
    read_only: true,
    side_effects_performed: [],
  };
}

/** True return-direction pointer: following it returns FROM from_vault_id TO to_vault_id (e.g. study -> home). */
export function returnPointer({
  fromVaultId, toVaultId, routeId, bridgeRef = null,
  createdAt = '2030-01-01T00:00:00.000Z', expiresAt = null,
  registryHash = null, epoch: pointerEpoch = null,
} = {}) {
  const fromId = text(fromVaultId, 'fromVaultId');
  const toId = text(toVaultId, 'toVaultId');
  const pointer = {
    schema_version: 'ocerina-return-pointer-v1',
    direction: 'return',
    pointer_id: `return_${sha256({ fromId, toId, routeId, createdAt }).slice(0, 16)}`,
    from_vault_id: fromId,
    to_vault_id: toId,
    return_from_vault_id: fromId,
    return_to_vault_id: toId,
    route_id: text(routeId, 'routeId'),
    bridge_ref: bridgeRef == null ? null : text(String(bridgeRef), 'bridgeRef'),
    scene_changed: true,
    created_at: text(createdAt, 'createdAt'),
    expires_at: expiresAt == null ? null : text(expiresAt, 'expiresAt'),
    revocable: true,
    status: 'active',
    ...(registryHash ? { registry_hash: text(registryHash, 'registryHash') } : {}),
    ...(pointerEpoch != null ? { epoch: epoch(pointerEpoch, 'epoch') } : {}),
  };
  return { ...pointer, pointer_hash: sha256(pointer) };
}

export function revokeReturnPointer(
  pointer,
  { reason = 'revoked', revokedAt = '2030-01-01T00:00:00.000Z' } = {},
) {
  const normalized = {
    ...pointer,
    status: 'revoked',
    revoked_at: revokedAt,
    revoke_reason: String(reason),
  };
  delete normalized.pointer_hash;
  return { ...normalized, pointer_hash: sha256(normalized) };
}

const RETURN_POINTER_KEYS = new Set([
  'schema_version', 'direction', 'pointer_id', 'from_vault_id', 'to_vault_id',
  'return_from_vault_id', 'return_to_vault_id', 'route_id', 'bridge_ref',
  'scene_changed', 'created_at', 'expires_at', 'revocable', 'status',
  'registry_hash', 'epoch', 'pointer_hash', 'revoked_at', 'revoke_reason',
]);

function returnPointerSchemaValid(pointer) {
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) return false;
  for (const key of Object.keys(pointer)) {
    if (!RETURN_POINTER_KEYS.has(key)) return false;
  }
  if (pointer.schema_version !== 'ocerina-return-pointer-v1') return false;
  if (pointer.direction !== 'return') return false;
  for (const field of ['pointer_id', 'from_vault_id', 'to_vault_id', 'route_id', 'created_at']) {
    if (typeof pointer[field] !== 'string' || !pointer[field].trim()) return false;
  }
  if (pointer.return_from_vault_id !== pointer.from_vault_id) return false;
  if (pointer.return_to_vault_id !== pointer.to_vault_id) return false;
  if (pointer.scene_changed !== true || pointer.revocable !== true) return false;
  if (!['active', 'revoked'].includes(pointer.status)) return false;
  if (pointer.bridge_ref != null && typeof pointer.bridge_ref !== 'string') return false;
  if (!Number.isFinite(Date.parse(pointer.created_at))) return false;
  if (pointer.expires_at != null && !Number.isFinite(Date.parse(pointer.expires_at))) return false;
  if (hasForbiddenContent(pointer, MAX_METADATA_DEPTH)) return false;
  return true;
}

export function validateReturnPointer(
  pointer,
  {
    registry = null, expectedFromVaultId = null, expectedToVaultId = null,
    epoch: expectedEpoch = undefined, allowedScopes = null, trustMeet = null,
    revokedPointerIds = [], revokedVaultIds = [], revokedRouteIds = [],
    enforceVaultEpoch = true, now = '2030-01-01T00:00:00.000Z',
  } = {},
) {
  const reasons = [];
  const revokedPointers = idSet(revokedPointerIds);
  const revokedVaults = idSet(revokedVaultIds);
  const revokedRoutes = idSet(revokedRouteIds);
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) {
    return { status: 'rejected', pointer_id: null, pointer_hash: null, reasons: ['return-pointer-schema-invalid'] };
  }
  if (!returnPointerSchemaValid(pointer)) reasons.push('return-pointer-schema-invalid');
  const body = Object.fromEntries(Object.entries(pointer).filter(([key]) => key !== 'pointer_hash'));
  if (typeof pointer.pointer_hash !== 'string' || pointer.pointer_hash !== sha256(body)) {
    reasons.push('return-pointer-hash-mismatch');
  }
  if (pointer.status === 'revoked' || revokedPointers.has(pointer.pointer_id)) {
    reasons.push('return-pointer-revoked');
  } else if (pointer.status !== 'active') {
    reasons.push('return-pointer-inactive');
  }
  const baseRouteId = typeof pointer.route_id === 'string' ? pointer.route_id.split(':hop')[0] : null;
  if ((pointer.route_id && revokedRoutes.has(pointer.route_id))
    || (baseRouteId && revokedRoutes.has(baseRouteId))) {
    reasons.push('route-revoked');
  }
  if (pointer.from_vault_id && pointer.from_vault_id === pointer.to_vault_id) {
    reasons.push('return-pointer-loop');
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) reasons.push('invalid-now');
  if (pointer.expires_at != null) {
    const expMs = Date.parse(pointer.expires_at);
    if (!Number.isFinite(expMs)) reasons.push('invalid-expires-at');
    else if (Number.isFinite(nowMs) && nowMs >= expMs) reasons.push('return-pointer-expired');
  }
  if (pointer.created_at) {
    const createdMs = Date.parse(pointer.created_at);
    if (Number.isFinite(createdMs) && Number.isFinite(nowMs) && nowMs < createdMs) {
      reasons.push('return-pointer-future');
    }
  }
  if (expectedFromVaultId && pointer.from_vault_id !== expectedFromVaultId) {
    reasons.push('return-pointer-from-mismatch');
  }
  if (expectedToVaultId && pointer.to_vault_id !== expectedToVaultId) {
    reasons.push('return-pointer-to-mismatch');
  }
  if (expectedEpoch !== undefined) {
    if (!Number.isInteger(pointer.epoch)) reasons.push('missing-epoch');
    else if (pointer.epoch !== expectedEpoch) {
      reasons.push(pointer.epoch < expectedEpoch ? 'old-epoch' : 'future-epoch');
    }
  }
  if (!registry?.get) {
    reasons.push('registry-required');
  } else {
    if (typeof pointer.registry_hash !== 'string' || pointer.registry_hash !== registry.registry_hash) {
      reasons.push('registry-hash-mismatch');
    }
    for (const [role, vaultId] of [['from', pointer.from_vault_id], ['to', pointer.to_vault_id]]) {
      const vault = registry.get(vaultId);
      if (!vault) {
        reasons.push(`return-${role}-unknown`);
        continue;
      }
      if (vault.status === 'revoked' || revokedVaults.has(vault.vault_id)) {
        reasons.push('return-vault-revoked');
      } else if (vault.status !== 'active') {
        reasons.push(`return-${role}-unavailable`);
      }
      if (allowedScopes && !scopeAllowed(vault.scope, allowedScopes)) {
        reasons.push('scope-denied');
      }
      if (trustMeet && trustRank(vault.trust) < trustRank(trustMeet)) {
        reasons.push('trust-below-meet');
      }
      if (enforceVaultEpoch && expectedEpoch !== undefined && vault.epoch !== expectedEpoch) {
        reasons.push(vault.epoch < expectedEpoch ? 'vault-stale-epoch' : 'vault-future-epoch');
      }
    }
  }
  const unique = [...new Set(reasons)];
  const status = unique.length
    ? (unique.includes('return-pointer-hash-mismatch') ? 'hash_mismatch' : 'rejected')
    : 'valid';
  return {
    status,
    pointer_id: pointer.pointer_id ?? null,
    pointer_hash: pointer.pointer_hash ?? null,
    reasons: unique,
  };
}

export function commitRouteProposal(
  proposal,
  {
    registry, currentVaultId, epoch: expectedEpoch, maxHops = MAX_ROUTE_HOPS,
    allowedScopes = null, trustMeet = null, revokedVaultIds = [], revokedRouteIds = [],
    homeVaultId = null, enforceTopology = true, enforceVaultEpoch = true,
    now = '2030-01-01T00:00:00.000Z', bridgeRef = null, pointerExpiresAt = null,
  } = {},
) {
  const validation = validateRouteProposal(proposal, {
    registry, currentVaultId, epoch: expectedEpoch, maxHops, allowedScopes, trustMeet,
    revokedVaultIds, revokedRouteIds, homeVaultId, enforceTopology, enforceVaultEpoch, now,
  });
  if (validation.status !== 'valid') {
    return {
      status: 'rejected',
      validation,
      executed: false,
      active_vault_switched: false,
      side_effects_performed: [],
      fallback_home: validation.fallback_home,
      degrade_to_home: validation.degrade_to_home,
    };
  }
  const route = [...proposal.route];
  const target = proposal.target_vault_id;
  // Direct return pointer points FROM entered target back TO origin (study -> home).
  const pointer = target && target !== proposal.current_vault_id
    ? returnPointer({
      fromVaultId: target,
      toVaultId: proposal.current_vault_id,
      routeId: proposal.proposal_id,
      bridgeRef,
      createdAt: now,
      expiresAt: pointerExpiresAt,
      registryHash: registry.registry_hash,
      epoch: proposal.epoch,
    })
    : null;
  // Hop-by-hop return chain unwinds in true return direction: study -> project -> home.
  const returnChain = [];
  for (let i = route.length - 1; i > 0; i -= 1) {
    returnChain.push(returnPointer({
      fromVaultId: route[i],
      toVaultId: route[i - 1],
      routeId: `${proposal.proposal_id}:hop${i}`,
      bridgeRef,
      createdAt: now,
      expiresAt: pointerExpiresAt,
      registryHash: registry.registry_hash,
      epoch: proposal.epoch,
    }));
  }
  return {
    status: 'committed',
    validation,
    proposal: { ...proposal },
    executed: false,
    active_vault_switched: false,
    side_effects_performed: [],
    transition: {
      direction: 'forward',
      from_vault_id: proposal.current_vault_id,
      to_vault_id: target,
      route,
      hops: route.length - 1,
      scene_changed: Boolean(pointer),
      route_reason: proposal.reason,
      registry_hash: registry.registry_hash,
      epoch: proposal.epoch,
    },
    return_pointer: pointer,
    return_chain: returnChain,
    fallback_home: validation.fallback_home,
    receipt: {
      type: 'route.commit',
      status: 'recorded',
      proposal_id: proposal.proposal_id,
      proposal_hash: proposal.proposal_hash,
      registry_hash: registry.registry_hash,
      from_vault_id: proposal.current_vault_id,
      to_vault_id: target,
      hops: route.length - 1,
    },
  };
}

function verifyRollbackCommitInput(commitResult) {
  const reasons = [];
  if (!commitResult || typeof commitResult !== 'object' || Array.isArray(commitResult)) {
    return ['invalid-commit'];
  }
  if (commitResult.status !== 'committed') reasons.push('commit-not-committed');
  const rcpt = commitResult.receipt;
  if (!rcpt || typeof rcpt !== 'object' || rcpt.type !== 'route.commit' || rcpt.status !== 'recorded') {
    reasons.push('invalid-commit-receipt');
  }
  if (typeof rcpt?.proposal_id !== 'string' || !rcpt.proposal_id.trim()) {
    reasons.push('missing-proposal-id');
  }
  if (typeof rcpt?.proposal_hash !== 'string' || !/^[0-9a-f]{64}$/.test(rcpt.proposal_hash)) {
    reasons.push('missing-proposal-hash');
  }
  const tr = commitResult.transition;
  if (!tr || typeof tr !== 'object' || typeof tr.from_vault_id !== 'string' || !tr.from_vault_id.trim()) {
    reasons.push('invalid-transition');
  }
  if (!Array.isArray(tr?.route) || tr.route.length < 1 || tr.route[0] !== tr.from_vault_id) {
    reasons.push('invalid-transition-route');
  }
  if (rcpt && tr) {
    if (rcpt.from_vault_id !== undefined && rcpt.from_vault_id !== tr.from_vault_id) {
      reasons.push('receipt-transition-mismatch');
    }
    if (rcpt.to_vault_id !== undefined && rcpt.to_vault_id !== tr.to_vault_id) {
      reasons.push('receipt-transition-mismatch');
    }
  }
  if (commitResult.proposal !== undefined) {
    const p = commitResult.proposal;
    if (!p || typeof p !== 'object' || Array.isArray(p) || p.proposal_hash !== sha256(proposalBody(p))) {
      reasons.push('proposal-hash-mismatch');
    } else if (rcpt && (p.proposal_id !== rcpt.proposal_id || p.proposal_hash !== rcpt.proposal_hash)) {
      reasons.push('proposal-receipt-mismatch');
    }
  }
  return [...new Set(reasons)];
}

export function rollbackRouteCommit(
  commitResult,
  {
    registry = null, homeVaultId = null, revokedVaultIds = [],
    expectedEpoch = null, enforceVaultEpoch = false,
    reason = 'route-rollback', now = '2030-01-01T00:00:00.000Z',
  } = {},
) {
  const invalidReasons = verifyRollbackCommitInput(commitResult);
  const fromVaultId = commitResult?.transition?.from_vault_id ?? null;
  const toVaultId = commitResult?.transition?.to_vault_id ?? null;
  const revokedVaults = idSet(revokedVaultIds);
  const fallbackHome = registry?.get
    ? resolveFallbackHome(registry, fromVaultId ?? '', {
      homeVaultId, revokedVaultIds: revokedVaults, expectedEpoch, enforceVaultEpoch,
    })
    : { vault_id: homeVaultId, available: Boolean(homeVaultId) };
  if (invalidReasons.length) {
    const receiptBody = {
      type: 'route.rollback',
      status: 'rejected',
      proposal_id: commitResult?.receipt?.proposal_id ?? null,
      from_vault_id: fromVaultId,
      aborted_target_vault_id: toVaultId,
      rolled_back_to: null,
      degraded_to_home: false,
      revoked_pointer_ids: [],
      reasons: invalidReasons,
      reason: String(reason),
      rolled_back_at: now,
    };
    return {
      status: 'rejected',
      valid_commit: false,
      reasons: invalidReasons,
      executed: false,
      active_vault_switched: false,
      side_effects_performed: [],
      rolled_back_to: null,
      degraded_to_home: false,
      fallback_home: fallbackHome,
      revoked_pointers: [],
      receipt: { ...receiptBody, receipt_hash: sha256(receiptBody) },
    };
  }
  const revokedPointers = [];
  const seen = new Set();
  const candidates = [
    ...(commitResult?.return_pointer ? [commitResult.return_pointer] : []),
    ...(Array.isArray(commitResult?.return_chain) ? commitResult.return_chain : []),
  ];
  for (const pointer of candidates) {
    if (!pointer?.pointer_id || seen.has(pointer.pointer_id)) continue;
    seen.add(pointer.pointer_id);
    revokedPointers.push(revokeReturnPointer(pointer, { reason, revokedAt: now }));
  }
  const originVault = registry?.get && fromVaultId ? registry.get(fromVaultId) : null;
  const originEpochOk = !enforceVaultEpoch || expectedEpoch == null || originVault?.epoch === expectedEpoch;
  const originAvailable = originVault
    ? originVault.status === 'active' && !revokedVaults.has(originVault.vault_id) && originEpochOk
    : Boolean(fromVaultId);
  const rolledBackTo = originAvailable
    ? fromVaultId
    : (fallbackHome.available ? fallbackHome.vault_id : null);
  const degradedToHome = !originAvailable && Boolean(fallbackHome.available);
  const receiptBody = {
    type: 'route.rollback',
    status: 'rolled_back',
    proposal_id: commitResult?.receipt?.proposal_id ?? null,
    from_vault_id: fromVaultId,
    aborted_target_vault_id: toVaultId,
    rolled_back_to: rolledBackTo,
    degraded_to_home: degradedToHome,
    revoked_pointer_ids: revokedPointers.map((item) => item.pointer_id),
    reason: String(reason),
    rolled_back_at: now,
  };
  return {
    status: 'rolled_back',
    valid_commit: true,
    executed: false,
    active_vault_switched: false,
    side_effects_performed: [],
    rolled_back_to: rolledBackTo,
    degraded_to_home: degradedToHome,
    fallback_home: fallbackHome,
    revoked_pointers: revokedPointers,
    receipt: { ...receiptBody, receipt_hash: sha256(receiptBody) },
  };
}

export const validateVaultDescriptor = vaultDescriptor;
export const createVaultRegistry = vaultRegistry;
export const routeProposal = proposeRoute;
