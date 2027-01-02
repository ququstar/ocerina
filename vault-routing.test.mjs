import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitRouteProposal, proposeRoute, returnPointer, revokeReturnPointer, vaultDescriptor, vaultRegistry, validateRouteProposal } from './vault-routing.mjs';

const base = (vault_id, kind, dimensions, parent_vault_id = null) => vaultDescriptor({
  vault_id, root: `C:/vaults/${vault_id}`, kind, dimensions, status: 'active', capabilities: ['read', 'lexical-search'],
  git: { repo: `repo:${vault_id}`, head: `head-${vault_id}` }, scope: `scope:${vault_id}`, epoch: 2,
  trust: 'ring1_workspace', source_hash: `source-${vault_id}`, parent_vault_id,
});

const registry = vaultRegistry([
  base('home', 'home', { profile: 'opelia' }),
  base('project', 'project', { profile: 'opelia', project: 'ocerina' }, 'home'),
  base('study', 'task', { profile: 'opelia', project: 'ocerina', scene: 'study' }, 'project'),
]);

test('registry is metadata-only, sorted, and rejects duplicate or dangling links', () => {
  assert.deepEqual(registry.list().map((item) => item.vault_id), ['home', 'project', 'study']);
  assert.equal(registry.get('study').root, 'C:/vaults/study');
  assert.throws(() => vaultRegistry([base('home', 'home', {}), base('home', 'home', {})]), /duplicate vault_id/);
  assert.throws(() => vaultRegistry([base('x', 'project', {}, 'missing')]), /unknown parent vault/);
});

test('route proposal ranks matching dimensions without switching', () => {
  const proposal = proposeRoute({ registry, currentVaultId: 'home', dimensions: { project: 'ocerina' }, kind: 'project', reason: 'project context' });
  assert.equal(proposal.status, 'proposal');
  assert.equal(proposal.target_vault_id, 'project');
  assert.deepEqual(proposal.route, ['home', 'project']);
  assert.deepEqual(proposal.side_effects, []);
  assert.equal(validateRouteProposal(proposal, { registry, currentVaultId: 'home', epoch: 2 }).status, 'valid');
});

test('route hard gate rejects tampering, loops, stale epoch, and unavailable target', () => {
  const proposal = proposeRoute({ registry, currentVaultId: 'home', dimensions: { project: 'ocerina' }, epoch: 2 });
  assert.equal(validateRouteProposal({ ...proposal, target_vault_id: 'study' }, { registry, currentVaultId: 'home', epoch: 2 }).status, 'hash_mismatch');
  assert.equal(validateRouteProposal({ ...proposal, route: ['home', 'home'], proposal_hash: proposal.proposal_hash }, { registry, currentVaultId: 'home', epoch: 2 }).reasons.includes('route-loop'), true);
  assert.equal(validateRouteProposal(proposal, { registry, currentVaultId: 'home', epoch: 3 }).reasons.includes('old-epoch'), true);
  const offline = vaultRegistry(registry.list().map((item) => ['project', 'study'].includes(item.vault_id) ? { ...item, status: 'offline' } : item));
  const degraded = proposeRoute({ registry: offline, currentVaultId: 'home', dimensions: { project: 'ocerina' } });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.target_vault_id, null);
});

test('commit records a transition and revocable return pointer without executing a switch', () => {
  const proposal = proposeRoute({ registry, currentVaultId: 'home', dimensions: { project: 'ocerina' }, reason: 'open project' });
  const committed = commitRouteProposal(proposal, { registry, currentVaultId: 'home', epoch: 2, bridgeRef: 'bridge:summary-1' });
  assert.equal(committed.status, 'committed');
  assert.equal(committed.executed, false);
  assert.equal(committed.return_pointer.scene_changed, true);
  assert.equal(committed.return_pointer.bridge_ref, 'bridge:summary-1');
  const revoked = revokeReturnPointer(committed.return_pointer, { reason: 'scene closed' });
  assert.equal(revoked.status, 'revoked');
  assert.notEqual(revoked.pointer_hash, committed.return_pointer.pointer_hash);
  assert.equal(returnPointer({ fromVaultId: 'home', toVaultId: 'project', routeId: 'r1' }).revocable, true);
});

console.log(JSON.stringify({ ok: true, suite: 'vault-routing', contracts: ['VaultDescriptor', 'RouteProposal', 'RouteCommit', 'ReturnPointer'] }));
