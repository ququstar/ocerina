import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.dirname(fileURLToPath(import.meta.url));
const apertureCli = path.join(root, 'bin', 'aperture.mjs');
const ocCli = path.join(root, 'bin', 'oc.mjs');

function runBin(binPath, args, { input = '' } = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    input,
    timeout: 30000,
    shell: false,
    windowsHide: true,
  });
}

function snapshotTree(dir) {
  if (!fs.existsSync(dir)) return null;
  const rows = [];
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        rows.push(`${path.relative(dir, full)}/`);
        walk(full);
      } else {
        const stat = fs.statSync(full);
        rows.push(`${path.relative(dir, full)}:${stat.size}:${Math.round(stat.mtimeMs)}`);
      }
    }
  };
  walk(dir);
  return rows;
}

function makeRegistryFixture(dir) {
  const mk = (vault_id, kind, dims, parent_vault_id = null, extra = {}) => ({
    vault_id,
    root: path.join(dir, 'vaults', vault_id),
    kind,
    dimensions: dims,
    status: 'active',
    capabilities: ['read', 'lexical-search'],
    git: { repo: `repo:${vault_id}`, head: `head-${vault_id}` },
    scope: `scope:ocerina:${vault_id}`,
    epoch: 4,
    trust: 'ring1_workspace',
    source_hash: `src-${vault_id}`,
    parent_vault_id,
    ...extra,
  });
  const descriptors = [
    mk('home', 'home', { profile: 'colorina' }, null, { trust: 'ring0_local' }),
    mk('project', 'project', { profile: 'colorina', project: 'ocerina', tag: ['core', 'v1'] }, 'home'),
    mk('study', 'task', { profile: 'colorina', project: 'ocerina', scene: 'study' }, 'project'),
    mk('leaf', 'session', { profile: 'colorina', project: 'ocerina', scene: 'study', topic: 'math' }, 'study'),
    mk('far', 'custom', { profile: 'colorina', topic: 'deep' }, 'leaf'),
    mk('external', 'scene', { profile: 'colorina', source: 'web' }, 'home', {
      scope: 'scope:external:web',
      trust: 'ring2_external',
    }),
    mk('offline-proj', 'project', { profile: 'colorina', project: 'legacy' }, 'home', { status: 'offline' }),
  ];
  const file = path.join(dir, 'registry.json');
  fs.writeFileSync(file, JSON.stringify({ descriptors }, null, 2), 'utf8');
  return file;
}

test('CLI vault registry and list are read-only, metadata-only, and never switch active vault', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-vault-cli-'));
  const vaultRoot = path.join(dir, 'vaults', 'home');
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.writeFileSync(path.join(vaultRoot, 'secret-note.md'), 'DO_NOT_INDEX_THIS_CONTENT\n', 'utf8');
  const regFile = makeRegistryFixture(dir);
  const before = snapshotTree(path.join(dir, 'vaults'));

  const regRes = runBin(apertureCli, ['vault', 'registry', '--registry', regFile, '--json']);
  assert.equal(regRes.status, 0, regRes.stderr);
  const regOut = JSON.parse(regRes.stdout);
  assert.equal(regOut.operation, 'vault-registry');
  assert.equal(regOut.count, 7);
  assert.equal(regOut.home_vault_id, 'home');
  assert.equal(regOut.metadata_only, true);
  assert.equal(regOut.read_only, true);
  assert.equal(regOut.active_vault_switched, false);
  assert.deepEqual(regOut.side_effects_performed, []);
  assert.equal(regRes.stdout.includes('DO_NOT_INDEX_THIS_CONTENT'), false);

  const listRes = runBin(ocCli, [
    'vault', 'list', '--registry', regFile, '--status', 'active',
    '--allowed-scope', 'scope:ocerina:*', '--trust', 'ring1_workspace', '--json',
  ]);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listOut = JSON.parse(listRes.stdout);
  assert.equal(listOut.operation, 'vault-list');
  assert.equal(listOut.total, 7);
  assert.deepEqual(listOut.vaults.map((v) => v.vault_id), ['far', 'home', 'leaf', 'project', 'study']);
  assert.equal(listOut.active_vault_switched, false);
  assert.deepEqual(snapshotTree(path.join(dir, 'vaults')), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI vault registry rejects content-smuggling fields to prevent universal content indexing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-vault-meta-'));
  const badDescriptorFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badDescriptorFile, JSON.stringify([{
    vault_id: 'home',
    root: path.join(dir, 'home'),
    kind: 'home',
    dimensions: { profile: 'colorina' },
    status: 'active',
    capabilities: ['read'],
    git: { head: 'abc' },
    scope: 'scope:home',
    epoch: 1,
    trust: 'ring0_local',
    source_hash: 'h1',
    content: 'raw vault body should be forbidden',
  }]), 'utf8');
  const res = runBin(apertureCli, ['vault', 'registry', '--registry', badDescriptorFile, '--json']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /metadata-only and forbids content field: content/);

  const upperFile = path.join(dir, 'bad-upper.json');
  fs.writeFileSync(upperFile, JSON.stringify([{
    vault_id: 'home', root: path.join(dir, 'home'), kind: 'home', dimensions: { profile: 'colorina' },
    status: 'active', capabilities: ['read'], git: { head: 'abc' }, scope: 'scope:home',
    epoch: 1, trust: 'ring0_local', source_hash: 'h1', BODY: 'uppercase body smuggling',
  }]), 'utf8');
  const resUpper = runBin(apertureCli, ['vault', 'registry', '--registry', upperFile, '--json']);
  assert.equal(resUpper.status, 1);
  assert.match(resUpper.stderr, /metadata-only and forbids content field: BODY/);

  const deepObj = { status: 'active' };
  let cur = deepObj;
  for (let i = 0; i < 10; i += 1) { cur.nest = {}; cur = cur.nest; }
  cur.content = 'deep smuggled body';
  const deepFile = path.join(dir, 'bad-deep.json');
  fs.writeFileSync(deepFile, JSON.stringify([{
    vault_id: 'home', root: path.join(dir, 'home'), kind: 'home', dimensions: { profile: 'colorina' },
    status: 'active', capabilities: ['read'], git: { head: 'abc' }, scope: 'scope:home',
    epoch: 1, trust: 'ring0_local', source_hash: 'h1', health: deepObj,
  }]), 'utf8');
  const resDeep = runBin(apertureCli, ['vault', 'registry', '--registry', deepFile, '--json']);
  assert.equal(resDeep.status, 1);
  assert.match(resDeep.stderr, /metadata-only|depth|forbids/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI vault propose and validate support 1-to-3 hop piping, hard gates, and degrade-to-home', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-vault-route-'));
  const regFile = makeRegistryFixture(dir);

  // 2-hop proposal via oc alias
  const p2Res = runBin(ocCli, [
    'vault', 'propose', '--registry', regFile, '--from', 'home',
    '--dim', 'project=ocerina', '--dim', 'scene=study', '--kind', 'task',
    '--reason', 'enter study scene', '--epoch', '4', '--json',
  ]);
  assert.equal(p2Res.status, 0, p2Res.stderr);
  const p2 = JSON.parse(p2Res.stdout);
  assert.equal(p2.operation, 'vault-propose');
  assert.equal(p2.active_vault_switched, false);
  assert.equal(p2.proposal.status, 'proposal');
  assert.deepEqual(p2.proposal.route, ['home', 'project', 'study']);
  assert.equal(p2.proposal.hops, 2);

  // Pipe vault propose output directly into vault validate via stdin '-'
  const v2Res = runBin(apertureCli, [
    'vault', 'validate', '--registry', regFile, '--proposal', '-',
    '--from', 'home', '--epoch', '4', '--allowed-scope', 'scope:ocerina:*',
    '--trust', 'ring1_workspace', '--json',
  ], { input: p2Res.stdout });
  assert.equal(v2Res.status, 0, v2Res.stderr);
  const v2 = JSON.parse(v2Res.stdout);
  assert.equal(v2.operation, 'vault-validate');
  assert.equal(v2.validation.status, 'valid');
  assert.equal(v2.validation.hops, 2);
  assert.equal(v2.active_vault_switched, false);

  // 3-hop proposal (home -> project -> study -> leaf)
  const p3Res = runBin(apertureCli, [
    'vault', 'propose', '--registry', regFile, '--from', 'home',
    '--dim', 'scene=study', '--dim', 'topic=math', '--kind', 'session',
    '--max-hops', '3', '--epoch', '4', '--json',
  ]);
  assert.equal(p3Res.status, 0, p3Res.stderr);
  const p3 = JSON.parse(p3Res.stdout);
  assert.deepEqual(p3.proposal.route, ['home', 'project', 'study', 'leaf']);
  assert.equal(p3.proposal.hops, 3);

  // 4-hop candidate ('far') exceeds maxHops=3 -> degrades to home
  const p4Res = runBin(apertureCli, [
    'vault', 'propose', '--registry', regFile, '--from', 'home',
    '--dim', 'topic=deep', '--kind', 'custom', '--max-hops', '3', '--epoch', '4', '--json',
  ]);
  assert.equal(p4Res.status, 0, p4Res.stderr);
  const p4 = JSON.parse(p4Res.stdout);
  assert.equal(p4.proposal.status, 'degraded');
  assert.equal(p4.proposal.target_vault_id, null);
  assert.equal(p4.proposal.degraded_to_home, true);
  assert.equal(p4.proposal.fallback_home.vault_id, 'home');
  assert.ok(p4.proposal.rejected_candidates.some((c) => c.vault_id === 'far' && c.reason === 'max-hops-exceeded'));

  // Validate rejects revoked intermediate vault, stale epoch, scope violation, and tampering
  const revRes = runBin(apertureCli, [
    'vault', 'validate', '--registry', regFile, '--proposal', '-',
    '--from', 'home', '--epoch', '4', '--revoked-vault', 'project', '--json',
  ], { input: p2Res.stdout });
  const revOut = JSON.parse(revRes.stdout);
  assert.equal(revOut.validation.status, 'rejected');
  assert.ok(revOut.validation.reasons.includes('vault-revoked'));
  assert.equal(revOut.validation.degrade_to_home, true);
  assert.equal(revOut.validation.fallback_home.vault_id, 'home');

  const tampered = { ...p2.proposal, target_vault_id: 'leaf' };
  const tamperedFile = path.join(dir, 'tampered.json');
  fs.writeFileSync(tamperedFile, JSON.stringify(tampered), 'utf8');
  const tamRes = runBin(apertureCli, [
    'vault', 'validate', '--registry', regFile, '--proposal', tamperedFile,
    '--from', 'home', '--epoch', '4', '--json',
  ]);
  assert.equal(tamRes.status, 0, tamRes.stderr);
  const tamOut = JSON.parse(tamRes.stdout);
  assert.equal(tamOut.validation.status, 'hash_mismatch');
  assert.ok(tamOut.validation.reasons.includes('hash-mismatch'));

  const scopeFail = runBin(apertureCli, [
    'vault', 'validate', '--registry', regFile, '--proposal', '-',
    '--from', 'home', '--epoch', '4', '--allowed-scope', 'scope:other:*', '--json',
  ], { input: p2Res.stdout });
  const scopeOut = JSON.parse(scopeFail.stdout);
  assert.equal(scopeOut.validation.status, 'rejected');
  assert.ok(scopeOut.validation.reasons.includes('scope-denied'));

  fs.rmSync(dir, { recursive: true, force: true });
});
