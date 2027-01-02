import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { sha256 } from './contracts.mjs';
import { assemble } from './assembly.mjs';
import {
  commitRouteProposal,
  normalizeReferenceProposal,
  proposeRoute,
  resolveFallbackHome,
  returnPointer,
  revokeReturnPointer,
  rollbackRouteCommit,
  validateReturnPointer,
  validateRouteProposal,
  vaultDescriptor,
  vaultRegistry,
} from './vault-routing.mjs';

function makeVault(vault_id, kind, dimensions, parent_vault_id = null, extra = {}) {
  return vaultDescriptor({
    vault_id,
    root: `C:/vaults/${vault_id}`,
    kind,
    dimensions,
    status: 'active',
    capabilities: ['read', 'lexical-search'],
    git: { repo: `repo:${vault_id}`, head: `head-${vault_id}` },
    scope: `scope:ocerina:${vault_id}`,
    epoch: 5,
    trust: 'ring1_workspace',
    source_hash: `source-${vault_id}`,
    parent_vault_id,
    ...extra,
  });
}

function makeThreeTierRegistry(overrides = {}) {
  const apply = (desc) => (overrides[desc.vault_id] ? { ...desc, ...overrides[desc.vault_id] } : desc);
  return vaultRegistry([
    apply(makeVault('home', 'home', { profile: 'colorina' }, null, { trust: 'ring0_local' })),
    apply(makeVault('project', 'project', { profile: 'colorina', project: 'ocerina' }, 'home')),
    apply(makeVault('study', 'task', { profile: 'colorina', project: 'ocerina', scene: 'study' }, 'project')),
    apply(makeVault('leaf', 'session', {
      profile: 'colorina', project: 'ocerina', scene: 'study', topic: 'proof',
    }, 'study')),
    apply(makeVault('ext', 'scene', { profile: 'colorina', source: 'web' }, 'home', {
      scope: 'scope:external:web',
      trust: 'ring2_external',
    })),
  ]);
}

test('E2E two-vault and three-vault routing integrates with assembly without switching or indexing vault files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-e2e-vaults-'));
  const dirs = ['home', 'project', 'study'].map((name) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'private.txt'), `CONTENT_${name}_NEVER_INDEX`, 'utf8');
    return [name, dir];
  });
  const mtimesBefore = Object.fromEntries(dirs.map(([name, dir]) => [
    name, fs.statSync(path.join(dir, 'private.txt')).mtimeMs,
  ]));

  const registry = vaultRegistry([
    makeVault('home', 'home', { profile: 'colorina' }, null, { root: dirs[0][1], trust: 'ring0_local' }),
    makeVault('project', 'project', { profile: 'colorina', project: 'ocerina' }, 'home', { root: dirs[1][1] }),
    makeVault('study', 'task', { profile: 'colorina', project: 'ocerina', scene: 'study' }, 'project', {
      root: dirs[2][1],
    }),
  ]);

  // 2-vault (1-hop): home -> project
  const prop1 = proposeRoute({
    registry, currentVaultId: 'home', dimensions: { project: 'ocerina' }, kind: 'project', epoch: 5,
  });
  assert.deepEqual(prop1.route, ['home', 'project']);
  const commit1 = commitRouteProposal(prop1, {
    registry, currentVaultId: 'home', epoch: 5, allowedScopes: ['scope:ocerina:*'], trustMeet: 'ring1_workspace',
  });
  assert.equal(commit1.status, 'committed');
  assert.equal(commit1.executed, false);
  assert.equal(commit1.active_vault_switched, false);
  assert.equal(commit1.return_chain.length, 1);

  const asm1 = assemble({
    packets: [
      { packet_id: 'h-anchor', slot: 'anchor', content: 'home anchor', vault_id: 'home', epoch: 5, trust: 'ring0_local' },
      { packet_id: 'p-state', slot: 'state', content: 'project state', vault_id: 'project', epoch: 5, trust: 'ring1_workspace' },
      { packet_id: 's-out', slot: 'evidence', content: 'study out of route', vault_id: 'study', epoch: 5, trust: 'ring1_workspace' },
    ],
    epoch: 5,
    trustMeet: 'ring1_workspace',
    allowedScopes: ['scope:ocerina:*'],
    registry,
    currentVaultId: 'home',
    routeTransition: commit1,
  });
  assert.equal(asm1.route.status, 'active');
  assert.equal(asm1.route.effective_vault_id, 'project');
  assert.equal(asm1.route.active_vault_switched, false);
  assert.deepEqual(asm1.frame.map((p) => p.packet_id), ['h-anchor', 'p-state']);
  assert.ok(asm1.record.excluded.some((e) => e.packet_id === 's-out' && e.reason === 'vault_not_in_route'));

  // 3-vault (2-hop): home -> project -> study
  const prop2 = proposeRoute({
    registry, currentVaultId: 'home', dimensions: { project: 'ocerina', scene: 'study' }, kind: 'task', epoch: 5,
  });
  assert.deepEqual(prop2.route, ['home', 'project', 'study']);
  assert.equal(prop2.hops, 2);
  const commit2 = commitRouteProposal(prop2, {
    registry, currentVaultId: 'home', epoch: 5, allowedScopes: ['scope:ocerina:*'], trustMeet: 'ring1_workspace',
  });
  assert.equal(commit2.status, 'committed');
  assert.equal(commit2.return_pointer.direction, 'return');
  assert.equal(commit2.return_pointer.from_vault_id, 'study');
  assert.equal(commit2.return_pointer.to_vault_id, 'home');
  assert.equal(commit2.return_pointer.return_from_vault_id, 'study');
  assert.equal(commit2.return_pointer.return_to_vault_id, 'home');
  assert.equal(commit2.return_chain.length, 2);
  assert.equal(commit2.return_chain[0].from_vault_id, 'study');
  assert.equal(commit2.return_chain[0].to_vault_id, 'project');
  assert.equal(commit2.return_chain[1].from_vault_id, 'project');
  assert.equal(commit2.return_chain[1].to_vault_id, 'home');

  const asm2 = assemble({
    packets: [
      { packet_id: 'h-anchor', slot: 'anchor', content: 'home anchor', vault_id: 'home', epoch: 5 },
      { packet_id: 'p-bridge', slot: 'state', content: 'project bridge', vault_id: 'project', epoch: 5 },
      {
        packet_id: 's-ev', slot: 'evidence', content: 'study evidence', vault_id: 'study', epoch: 5,
        return_pointer_id: commit2.return_pointer.pointer_id,
      },
    ],
    epoch: 5,
    trustMeet: 'ring1_workspace',
    allowedScopes: ['scope:ocerina:*'],
    registry,
    currentVaultId: 'home',
    routeTransition: commit2,
  });
  assert.equal(asm2.route.status, 'active');
  assert.equal(asm2.route.hops, 2);
  assert.equal(asm2.route.effective_vault_id, 'study');
  assert.deepEqual(asm2.frame.map((p) => p.packet_id), ['h-anchor', 'p-bridge', 's-ev']);
  assert.equal(JSON.stringify(asm2).includes('NEVER_INDEX'), false);

  for (const [name, dir] of dirs) {
    assert.equal(fs.statSync(path.join(dir, 'private.txt')).mtimeMs, mtimesBefore[name]);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('P1 hard gates enforce scope, trust, epoch, revoke, 2-to-3 hops, loops, disconnected jumps, and home fallback', () => {
  const registry = makeThreeTierRegistry();

  // 3-hop valid: home -> project -> study -> leaf
  const prop3 = proposeRoute({
    registry, currentVaultId: 'home', dimensions: { scene: 'study', topic: 'proof' }, kind: 'session', epoch: 5,
  });
  assert.deepEqual(prop3.route, ['home', 'project', 'study', 'leaf']);
  assert.equal(prop3.hops, 3);
  const val3 = validateRouteProposal(prop3, {
    registry, currentVaultId: 'home', epoch: 5, allowedScopes: ['scope:ocerina:*'], trustMeet: 'ring1_workspace',
  });
  assert.equal(val3.status, 'valid');

  // Heuristic / model reference-only proposals MUST obey hard gates:
  // (a) 2-hop loop: home -> project -> home
  const loopProp = normalizeReferenceProposal({
    registry, currentVaultId: 'home', route: ['home', 'project', 'home'], epoch: 5, source: 'model',
  });
  const loopVal = validateRouteProposal(loopProp, { registry, currentVaultId: 'home', epoch: 5 });
  assert.equal(loopVal.status, 'rejected');
  assert.ok(loopVal.reasons.includes('route-loop'));
  assert.equal(loopVal.degrade_to_home, true);

  // (b) Disconnected jump skipping intermediate vault: home -> study
  const jumpProp = normalizeReferenceProposal({
    registry, currentVaultId: 'home', route: ['home', 'study'], epoch: 5, source: 'heuristic',
  });
  const jumpVal = validateRouteProposal(jumpProp, { registry, currentVaultId: 'home', epoch: 5 });
  assert.equal(jumpVal.status, 'rejected');
  assert.ok(jumpVal.reasons.includes('disconnected-hop'));

  // (c) 4-hop exceeds max 3 hops
  const reg5 = vaultRegistry([
    ...registry.list(),
    makeVault('deep', 'custom', { depth: '4' }, 'leaf'),
  ]);
  const fourHop = normalizeReferenceProposal({
    registry: reg5, currentVaultId: 'home', route: ['home', 'project', 'study', 'leaf', 'deep'],
    epoch: 5, maxHops: 4, source: 'model',
  });
  const fourVal = validateRouteProposal(fourHop, { registry: reg5, currentVaultId: 'home', epoch: 5 });
  assert.equal(fourVal.status, 'rejected');
  assert.ok(fourVal.reasons.includes('max-hops-exceeded'));

  // (d) Trust below meet (ext is ring2_external, gate demands ring1_workspace)
  const extProp = proposeRoute({
    registry, currentVaultId: 'home', dimensions: { source: 'web' }, epoch: 5,
  });
  assert.equal(extProp.target_vault_id, 'ext');
  const trustFail = validateRouteProposal(extProp, {
    registry, currentVaultId: 'home', epoch: 5, trustMeet: 'ring1_workspace',
  });
  assert.equal(trustFail.status, 'rejected');
  assert.ok(trustFail.reasons.includes('trust-below-meet'));

  // (e) Scope denied
  const scopeFail = validateRouteProposal(extProp, {
    registry, currentVaultId: 'home', epoch: 5, allowedScopes: ['scope:ocerina:*'],
  });
  assert.equal(scopeFail.status, 'rejected');
  assert.ok(scopeFail.reasons.includes('scope-denied'));

  // (f) Vault epoch drift (target vault epoch=4 while expected epoch=5)
  const staleVaultReg = makeThreeTierRegistry({ study: { epoch: 4 } });
  const staleProp = normalizeReferenceProposal({
    registry: staleVaultReg, currentVaultId: 'home', route: ['home', 'project', 'study'], epoch: 5,
  });
  const staleVal = validateRouteProposal(staleProp, {
    registry: staleVaultReg, currentVaultId: 'home', epoch: 5,
  });
  assert.equal(staleVal.status, 'rejected');
  assert.ok(staleVal.reasons.includes('vault-stale-epoch'));

  // (g) Intermediate vault revoked blocks transit to study and degrades to home
  const midRevReg = makeThreeTierRegistry({ project: { status: 'revoked' } });
  const midProp = proposeRoute({
    registry: midRevReg, currentVaultId: 'home', dimensions: { scene: 'study' }, epoch: 5,
  });
  assert.equal(midProp.status, 'degraded');
  assert.equal(midProp.target_vault_id, null);
  assert.equal(midProp.degraded_to_home, true);
  assert.equal(midProp.fallback_home.vault_id, 'home');

  // (h) Reference-only violation (forged permissions / side_effects)
  const forged = { ...prop3, permissions: ['write'], side_effects: ['switch_vault'] };
  const forgedVal = validateRouteProposal(forged, { registry, currentVaultId: 'home', epoch: 5 });
  assert.equal(forgedVal.status, 'hash_mismatch');
  assert.ok(forgedVal.reasons.includes('reference-only-violation'));

  // (i) Degraded proposal cannot be committed or validated as active route
  const degVal = validateRouteProposal(midProp, { registry: midRevReg, currentVaultId: 'home', epoch: 5 });
  assert.equal(degVal.status, 'rejected');
  assert.ok(degVal.reasons.includes('proposal-status-degraded'));
  const degCommit = commitRouteProposal(midProp, { registry: midRevReg, currentVaultId: 'home', epoch: 5 });
  assert.equal(degCommit.status, 'rejected');
  assert.equal(degCommit.degrade_to_home, true);

  // (j) Full-depth & case-insensitive metadata-only guard + self-referential link rejection
  const deepSmuggle = { status: 'active' };
  let cursor = deepSmuggle;
  for (let d = 0; d < 10; d += 1) { cursor.nest = {}; cursor = cursor.nest; }
  cursor.content = '10-layer-nested-smuggled-body';
  assert.throws(() => vaultDescriptor({ ...makeVault('deep-bad', 'custom', { ok: '1' }), health: deepSmuggle }),
    /metadata-only|depth|forbids/);
  assert.throws(() => vaultDescriptor({ ...makeVault('case-bad', 'custom', { ok: '1' }), Content: 'upper' }),
    /metadata-only and forbids content field: Content/);
  assert.throws(() => vaultDescriptor({ ...makeVault('body-bad', 'custom', { BODY: 'upper' }) }),
    /metadata-only and forbids content field: BODY/);
  assert.throws(() => vaultDescriptor({ ...makeVault('unknown-bad', 'custom', { ok: '1' }), extra_key: 'x' }),
    /forbids unknown field: extra_key/);
  assert.throws(() => makeVault('self-loop', 'project', { a: '1' }, 'self-loop'), /self-referential vault link/);

  // (k) Malformed ReturnPointer & null registry hard rejection (P0-2)
  const emptyPtrBody = { status: 'active' };
  const emptyPtr = { ...emptyPtrBody, pointer_hash: sha256(emptyPtrBody) };
  const emptyVal = validateReturnPointer(emptyPtr, { registry: null });
  assert.equal(emptyVal.status, 'rejected');
  assert.ok(emptyVal.reasons.includes('return-pointer-schema-invalid'));
  assert.ok(emptyVal.reasons.includes('registry-required'));
  const asmNullReg = assemble({
    packets: [{ packet_id: 'p1', slot: 'anchor', content: 'x', epoch: 5 }],
    epoch: 5,
    returnPointer: emptyPtr,
    registry: null,
  });
  assert.equal(asmNullReg.route.status, 'rejected');
  assert.notEqual(asmNullReg.route.status, 'active');

  // (l) Unified ReturnPointer gate checks BOTH ends (active/scope/trust/epoch/registry_hash) & home fallback epoch
  const ptrStudyHome = returnPointer({
    fromVaultId: 'study', toVaultId: 'home', routeId: 'r-gate',
    registryHash: registry.registry_hash, epoch: 5,
  });
  assert.equal(validateReturnPointer(ptrStudyHome, { registry: null }).status, 'rejected');
  assert.equal(validateReturnPointer(ptrStudyHome, {
    registry, epoch: 5, allowedScopes: ['scope:ocerina:*'], trustMeet: 'ring1_workspace',
  }).status, 'valid');
  const offlineHomeReg = makeThreeTierRegistry({ home: { status: 'offline' } });
  const toOfflineVal = validateReturnPointer(ptrStudyHome, { registry: offlineHomeReg, epoch: 5 });
  assert.equal(toOfflineVal.status, 'rejected');
  assert.ok(toOfflineVal.reasons.includes('return-to-unavailable'));
  assert.ok(toOfflineVal.reasons.includes('registry-hash-mismatch'));
  const scopePtrFail = validateReturnPointer(ptrStudyHome, {
    registry, epoch: 5, allowedScopes: ['scope:only-other:*'],
  });
  assert.equal(scopePtrFail.status, 'rejected');
  assert.ok(scopePtrFail.reasons.includes('scope-denied'));
  const epochPtrFail = validateReturnPointer(ptrStudyHome, { registry, epoch: 6 });
  assert.equal(epochPtrFail.status, 'rejected');
  assert.ok(epochPtrFail.reasons.includes('old-epoch'));
  assert.ok(epochPtrFail.reasons.includes('vault-stale-epoch'));

  // Stale home epoch rejected by resolveFallbackHome when enforceVaultEpoch=true
  const staleHomeReg = makeThreeTierRegistry({ home: { epoch: 4 } });
  const fbStale = resolveFallbackHome(staleHomeReg, 'study', { expectedEpoch: 5, enforceVaultEpoch: true });
  assert.equal(fbStale.available, false);
  assert.equal(fbStale.reason, 'vault-stale-epoch');

  // (m) Malformed timestamps and forged hops mismatch
  const badExp = validateRouteProposal({ ...prop3, expires_at: 'not-a-date' }, {
    registry, currentVaultId: 'home', epoch: 5,
  });
  assert.ok(badExp.reasons.includes('invalid-expires-at'));
  const badHops = validateRouteProposal({ ...prop3, hops: 1 }, {
    registry, currentVaultId: 'home', epoch: 5,
  });
  assert.ok(badHops.reasons.includes('hops-mismatch'));

  // (n) Non-home origin degrades directly to home when intermediate vault is revoked
  const studyFallback = proposeRoute({
    registry: midRevReg, currentVaultId: 'study', dimensions: { source: 'web' }, epoch: 5,
  });
  assert.equal(studyFallback.status, 'degraded');
  assert.equal(studyFallback.degraded_to_home, true);
  assert.equal(studyFallback.fallback_home.vault_id, 'home');
  assert.equal(studyFallback.fallback_home.direct_fallback, true);
});

test('assembly degrades cleanly to home and emits rollback receipt when committed route or return pointer fails', () => {
  const registry = makeThreeTierRegistry();
  const prop = proposeRoute({
    registry, currentVaultId: 'home', dimensions: { project: 'ocerina', scene: 'study' }, kind: 'task', epoch: 5,
  });
  const committed = commitRouteProposal(prop, {
    registry, currentVaultId: 'home', epoch: 5, pointerExpiresAt: '2030-01-01T01:00:00.000Z',
  });
  assert.equal(committed.status, 'committed');

  // Case 1: Intermediate vault 'project' gets revoked after commit -> assembly degrades to home & rolls back
  const degradedAsm = assemble({
    packets: [
      { packet_id: 'home-safe', slot: 'anchor', content: 'home anchor', vault_id: 'home', epoch: 5 },
      { packet_id: 'proj-bad', slot: 'state', content: 'revoked proj', vault_id: 'project', epoch: 5 },
      { packet_id: 'study-blocked', slot: 'evidence', content: 'study blocked', vault_id: 'study', epoch: 5 },
    ],
    epoch: 5,
    registry,
    currentVaultId: 'home',
    routeTransition: committed,
    revokedVaultIds: ['project'],
  });
  assert.equal(degradedAsm.route.status, 'degraded_home');
  assert.equal(degradedAsm.route.degraded_to_home, true);
  assert.equal(degradedAsm.route.effective_vault_id, 'home');
  assert.ok(degradedAsm.route.reasons.includes('vault-revoked'));
  assert.deepEqual(degradedAsm.frame.map((p) => p.packet_id), ['home-safe']);
  assert.ok(degradedAsm.record.excluded.some((e) => e.packet_id === 'proj-bad' && e.reason === 'vault_revoked'));
  assert.ok(degradedAsm.record.excluded.some((e) => e.packet_id === 'study-blocked' && e.reason === 'route_rejected'));
  assert.equal(degradedAsm.route.rollback.status, 'rolled_back');
  assert.equal(degradedAsm.route.rollback.rolled_back_to, 'home');
  assert.equal(degradedAsm.route.rollback.revoked_pointers.length, 3);
  assert.equal(degradedAsm.route.rollback.receipt.receipt_hash.length, 64);

  // Case 2: Return pointer expires -> assembly rejects pointer & degrades to home
  const expiredAsm = assemble({
    packets: [
      { packet_id: 'home-safe', slot: 'anchor', content: 'home anchor', vault_id: 'home', epoch: 5 },
      {
        packet_id: 'study-ptr', slot: 'evidence', content: 'needs return ptr', vault_id: 'study', epoch: 5,
        return_pointer_id: committed.return_pointer.pointer_id,
      },
    ],
    epoch: 5,
    registry,
    currentVaultId: 'home',
    routeTransition: committed,
    now: '2030-01-01T02:00:00.000Z',
  });
  assert.equal(expiredAsm.route.status, 'degraded_home');
  assert.ok(expiredAsm.route.reasons.includes('return-pointer-expired'));
  assert.deepEqual(expiredAsm.frame.map((p) => p.packet_id), ['home-safe']);
  assert.ok(expiredAsm.record.excluded.some(
    (e) => e.packet_id === 'study-ptr' && e.reason === 'return_pointer_invalid',
  ));

  // Case 3: Explicit failure rollback revokes every return pointer in multi-hop chain & fails re-validation
  const rb = rollbackRouteCommit(committed, { registry, reason: 'downstream-write-aborted' });
  assert.equal(rb.status, 'rolled_back');
  assert.equal(rb.executed, false);
  assert.equal(rb.active_vault_switched, false);
  assert.deepEqual(rb.side_effects_performed, []);
  assert.equal(rb.rolled_back_to, 'home');
  assert.equal(rb.revoked_pointers.length, 3);
  for (const ptr of rb.revoked_pointers) {
    assert.equal(ptr.status, 'revoked');
    const check = validateReturnPointer(ptr, { registry });
    assert.equal(check.status, 'rejected');
    assert.ok(check.reasons.includes('return-pointer-revoked'));
  }

  // Case 4: Rollback when non-home origin is revoked falls back straight to home
  const pFromProj = proposeRoute({
    registry, currentVaultId: 'project', dimensions: { scene: 'study' }, kind: 'task', epoch: 5,
  });
  const cFromProj = commitRouteProposal(pFromProj, { registry, currentVaultId: 'project', epoch: 5 });
  const rbHome = rollbackRouteCommit(cFromProj, {
    registry, revokedVaultIds: ['project'], reason: 'origin-compromised',
  });
  assert.equal(rbHome.rolled_back_to, 'home');
  assert.equal(rbHome.degraded_to_home, true);

  // Case 5: Standalone revoked or tampered return pointer validation
  const ptr = returnPointer({
    fromVaultId: 'home', toVaultId: 'project', routeId: 'r9', registryHash: registry.registry_hash,
  });
  assert.equal(validateReturnPointer(ptr, { registry }).status, 'valid');
  assert.equal(validateReturnPointer({ ...ptr, to_vault_id: 'study' }, { registry }).status, 'hash_mismatch');
  assert.equal(validateReturnPointer(revokeReturnPointer(ptr), { registry }).status, 'rejected');
  const ptrNoRegHash = returnPointer({ fromVaultId: 'home', toVaultId: 'project', routeId: 'r9-nohash' });
  const noHashVal = validateReturnPointer(ptrNoRegHash, { registry });
  assert.equal(noHashVal.status, 'rejected');
  assert.ok(noHashVal.reasons.includes('registry-hash-mismatch'));
});

test('stress and determinism benchmark: 120-vault cyclic graph with 400 routes and 200 assemblies', () => {
  const descriptors = [
    makeVault('home', 'home', { profile: 'bench', tier: '0' }, null, { trust: 'ring0_local' }),
  ];
  for (let p = 0; p < 10; p += 1) {
    const pid = `proj-${String(p).padStart(2, '0')}`;
    const rel = p > 0 ? [`proj-${String(p - 1).padStart(2, '0')}`] : [];
    descriptors.push(makeVault(pid, 'project', {
      profile: 'bench', project: pid, group: `g${p % 3}`,
    }, 'home', {
      related_vault_ids: rel,
      status: p === 9 ? 'offline' : 'active',
    }));
    for (let s = 0; s < 4; s += 1) {
      const sid = `scene-${p}-${s}`;
      descriptors.push(makeVault(sid, 'scene', {
        profile: 'bench', project: pid, scene: `s${s}`, group: `g${p % 3}`,
      }, pid, {
        related_vault_ids: s > 0 ? [`scene-${p}-${s - 1}`] : [],
        status: s === 3 && p === 8 ? 'revoked' : 'active',
      }));
      for (let t = 0; t < 2; t += 1) {
        const tid = `task-${p}-${s}-${t}`;
        descriptors.push(makeVault(tid, 'task', {
          profile: 'bench', project: pid, scene: `s${s}`, task: `t${t}`,
        }, sid, {
          related_vault_ids: [pid], // intentional cycle back to project
        }));
      }
    }
  }
  const registry = vaultRegistry(descriptors);
  assert.equal(registry.count, 131);

  const runPass = () => {
    const hashes = [];
    const latencies = [];
    let degradedCount = 0;
    for (let i = 0; i < 400; i += 1) {
      const p = i % 10;
      const s = i % 4;
      const t = i % 2;
      const start = performance.now();
      const dims = i % 10 === 9
        ? { project: 'proj-09', impossible: 'none' }
        : { project: `proj-${String(p).padStart(2, '0')}`, scene: `s${s}`, task: `t${t}` };
      const proposal = proposeRoute({
        registry,
        currentVaultId: 'home',
        dimensions: dims,
        kind: i % 10 === 9 ? 'custom' : 'task',
        epoch: 5,
        maxHops: 3,
      });
      if (proposal.status === 'degraded') degradedCount += 1;
      const validation = validateRouteProposal(proposal, {
        registry, currentVaultId: 'home', epoch: 5, allowedScopes: ['scope:ocerina:*'],
      });
      assert.ok(proposal.hops <= 3);
      assert.equal(new Set(proposal.route).size, proposal.route.length);
      if (proposal.status === 'proposal') assert.equal(validation.status, 'valid');
      if (i < 200) {
        const committed = proposal.status === 'proposal'
          ? commitRouteProposal(proposal, { registry, currentVaultId: 'home', epoch: 5 })
          : proposal;
        const asm = assemble({
          packets: [
            { packet_id: `h-${i}`, slot: 'anchor', content: `home ${i}`, vault_id: 'home', epoch: 5 },
            {
              packet_id: `t-${i}`, slot: 'evidence', content: `target ${i}`,
              vault_id: proposal.target_vault_id ?? 'home', epoch: 5,
            },
          ],
          epoch: 5,
          registry,
          currentVaultId: 'home',
          routeTransition: committed,
        });
        hashes.push(`${proposal.proposal_hash}:${asm.record.record_hash}`);
      } else {
        hashes.push(proposal.proposal_hash);
      }
      latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    return {
      hashes,
      p50Ms: latencies[Math.floor(latencies.length * 0.5)],
      p95Ms: latencies[Math.floor(latencies.length * 0.95)],
      degradedCount,
      degradeRate: Number((degradedCount / 400).toFixed(4)),
      totalMs: latencies.reduce((sum, x) => sum + x, 0),
    };
  };

  const first = runPass();
  const second = runPass();
  assert.deepEqual(first.hashes, second.hashes);
  assert.ok(first.p95Ms < 50, `expected p95 < 50ms, got ${first.p95Ms.toFixed(2)}ms`);
  console.log(JSON.stringify({
    ok: true,
    suite: 'vault-routing-stress',
    vaults: registry.count,
    routes: 400,
    assemblies: 200,
    deterministic: true,
    timeouts: 0,
    degraded: first.degradedCount,
    degrade_rate: first.degradeRate,
    p50_ms: Number(first.p50Ms.toFixed(3)),
    p95_ms: Number(first.p95Ms.toFixed(3)),
    total_ms: Number(first.totalMs.toFixed(2)),
  }));
});
