import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.dirname(fileURLToPath(import.meta.url));
const mcpBin = path.join(root, 'bin', 'aperture-mcp.mjs');
const ocBin = path.join(root, 'bin', 'oc.mjs');

function runMcp(messages, { args = [], env = {}, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpBin, ...args], {
      cwd,
      windowsHide: true,
      shell: false,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(stderr || `MCP exited ${code}`));
      else resolve(stdout.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)));
    });
    child.stdin.end(`${messages.map((m) => JSON.stringify(m)).join('\n')}\n`);
  });
}

test('MCP opt-in --vault-tools exposes 5 read-only multi-vault tools while default stays frozen at 4', async () => {
  const defMsgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  assert.deepEqual(defMsgs[1].result.tools.map((t) => t.name), [
    'aperture_start', 'aperture_check', 'aperture_open', 'aperture_ingest',
  ]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-vault-mcp-'));
  const homeDir = path.join(tmp, 'home');
  const projDir = path.join(tmp, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'a.md'), 'home mcp_needle\n', 'utf8');
  fs.writeFileSync(path.join(projDir, 'b.md'), 'proj mcp_needle\n', 'utf8');
  fs.writeFileSync(path.join(projDir, '.env'), 'mcp_needle SECRET_MCP_ENV=nope\n', 'utf8');

  const optMsgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'aperture_vault_discover', arguments: { vaults: [`home=${homeDir}`, `proj=${projDir}`] } },
    },
  ], { args: ['--vault-tools'], cwd: tmp });

  assert.equal(optMsgs[1].result.tools.length, 9);
  const disc = optMsgs[2].result.structuredContent;
  assert.equal(disc.operation, 'vault-discover');
  assert.equal(disc.count, 2);
  assert.equal(disc.active_vault_switched, false);

  const regFile = path.join(tmp, 'reg.json');
  fs.writeFileSync(regFile, JSON.stringify(disc), 'utf8');

  const routeMsgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'aperture_vault_list', arguments: { registry: regFile, kind: 'project' } },
    },
    {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'aperture_vault_propose', arguments: { registry: regFile, from: 'home', dims: ['name=proj'] } },
    },
  ], { env: { APERTURE_MCP_VAULT_TOOLS: '1' }, cwd: tmp });

  assert.equal(routeMsgs[1].result.structuredContent.count, 1);
  const proposal = routeMsgs[2].result.structuredContent.proposal;
  assert.deepEqual(proposal.route, ['home', 'proj']);
  assert.ok(proposal.candidates[0].score_breakdown, 'fitted route scorer exposes score_breakdown');

  const valAsmMsgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'aperture_vault_validate', arguments: { registry: regFile, proposal, from: 'home' } },
    },
    {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'aperture_vault_assemble', arguments: { registry: regFile, proposal, from: 'home', query: 'mcp_needle' } },
    },
  ], { args: ['--vault-tools'], cwd: tmp });

  assert.equal(valAsmMsgs[1].result.structuredContent.validation.status, 'valid');
  const asm = valAsmMsgs[2].result.structuredContent;
  assert.equal(asm.assembly.route.status, 'active');
  assert.equal(asm.active_vault_switched, false);
  assert.equal(JSON.stringify(asm).includes('SECRET_MCP_ENV'), false);

  // CLI oc vault rollback reads piped assemble output's commit and emits verifiable rollback receipt
  const rbRes = spawnSync(process.execPath, [
    ocBin, 'vault', 'rollback', '--commit', '-', '--registry', regFile, '--reason', 'mcp-rollback-test', '--json',
  ], { cwd: root, encoding: 'utf8', input: JSON.stringify(asm), timeout: 20000, shell: false, windowsHide: true });
  assert.equal(rbRes.status, 0, rbRes.stderr);
  const rbOut = JSON.parse(rbRes.stdout);
  assert.equal(rbOut.operation, 'vault-rollback');
  assert.equal(rbOut.rollback.status, 'rolled_back');
  assert.equal(rbOut.rollback.rolled_back_to, 'home');
  assert.equal(rbOut.rollback.revoked_pointers.length, 2);
  assert.equal(rbOut.active_vault_switched, false);

  // QunaI M' regression: outside-workspace paths rejected before read & malformed JSON never echoes file bytes
  const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-outside-'));
  const outsideFile = path.join(outsideTmp, 'host-ini.txt');
  fs.writeFileSync(outsideFile, '; OUTSIDE_SECRET_HEAD_LEAK_42\n[fonts]\n', 'utf8');
  const insideBadJson = path.join(tmp, 'bad.txt');
  fs.writeFileSync(insideBadJson, '; INSIDE_HEAD_LEAK_99\nnot-json\n', 'utf8');
  const smuggledSpec = path.join(tmp, 'smuggle-spec.json');
  fs.writeFileSync(smuggledSpec, JSON.stringify({ vaults: [{ vault_id: 'esc', root: outsideTmp }] }), 'utf8');
  const mPrimeMsgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aperture_vault_discover', arguments: { spec: outsideFile } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'aperture_vault_validate', arguments: { registry: outsideFile, proposal } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'aperture_vault_assemble', arguments: { registry: outsideFile, from: 'home' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'aperture_vault_discover', arguments: { spec: insideBadJson } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'aperture_vault_list', arguments: { registry: tmp } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'aperture_vault_discover', arguments: { spec: smuggledSpec } } },
  ], { args: ['--vault-tools'], cwd: tmp });
  for (const m of mPrimeMsgs.slice(0, 3)) {
    assert.ok(m.error);
    assert.match(m.error.message, /outside workspace root/);
    assert.equal(m.error.message.includes('OUTSIDE_SECRET_HEAD_LEAK_42'), false);
  }
  assert.ok(mPrimeMsgs[3].error);
  assert.match(mPrimeMsgs[3].error.message, /malformed JSON|invalid JSON/);
  assert.equal(mPrimeMsgs[3].error.message.includes('INSIDE_HEAD_LEAK_99'), false);
  assert.ok(mPrimeMsgs[4].error);
  assert.equal(mPrimeMsgs[4].error.message.includes('EISDIR'), false);
  assert.ok(mPrimeMsgs[5].error);
  assert.match(mPrimeMsgs[5].error.message, /escapes allowedRoots|outside workspace root/);
  fs.rmSync(outsideTmp, { recursive: true, force: true });

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('MCP M-prime symlink/junction smuggling: reject escaping root/companion & dangling links', async () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-symlink-esc-'));
  const ws = path.join(outer, 'workspace');
  const outside = path.join(outer, 'outside');
  const outsideComp = path.join(outer, 'outside-comp');
  const okHome = path.join(ws, 'home');
  const vanishDir = path.join(outer, 'vanish-target');
  fs.mkdirSync(okHome, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(outsideComp, { recursive: true });
  fs.mkdirSync(vanishDir, { recursive: true });
  fs.writeFileSync(path.join(okHome, 'note.md'), 'HOME_SAFE_TOKEN\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'public.md'), 'OUTSIDE_CANARY_NEVER_ALLOWED\n', 'utf8');
  fs.writeFileSync(
    path.join(outsideComp, 'ingest-hook.jsonl'),
    `${JSON.stringify({ segment_id: 's1', status: 'ok', normalized: 'OUTSIDE_COMP_CANARY_99' })}\n`,
    'utf8',
  );

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const rootLink = path.join(ws, 'link');
  const compLink = path.join(ws, 'comp-link');
  const danglingLink = path.join(ws, 'dangling-link');
  fs.symlinkSync(outside, rootLink, linkType);
  fs.symlinkSync(outsideComp, compLink, linkType);
  fs.symlinkSync(vanishDir, danglingLink, linkType);
  fs.rmSync(vanishDir, { recursive: true, force: true });

  const makeReg = (name, descriptors) => {
    const file = path.join(ws, name);
    fs.writeFileSync(file, JSON.stringify({ descriptors }), 'utf8');
    return file;
  };
  const baseDesc = {
    vault_id: 'home', kind: 'home', status: 'active', scope: 'scope:home',
    dimensions: { name: 'home' }, epoch: 0, trust: 'ring0_local', capabilities: ['read'],
    git: { repo: 'home', head: 'non-git', clean: null, dirty_count: 0 },
    source_hash: 'a'.repeat(64),
    health: { status: 'active', root_exists: true },
  };
  const regRootEscape = makeReg('reg-root-escape.json', [{ ...baseDesc, root: rootLink }]);
  const regNestedEscape = makeReg('reg-nested-escape.json', [
    { ...baseDesc, root: path.join(rootLink, 'missing-sub') },
  ]);
  const regCompEscape = makeReg('reg-comp-escape.json', [
    { ...baseDesc, root: okHome, companion: compLink },
  ]);
  const regDanglingRoot = makeReg('reg-dangling-root.json', [{ ...baseDesc, root: danglingLink }]);
  const regDanglingNested = makeReg('reg-dangling-nested.json', [
    { ...baseDesc, root: path.join(danglingLink, 'missing-sub') },
  ]);
  const regDanglingComp = makeReg('reg-dangling-comp.json', [
    { ...baseDesc, root: okHome, companion: danglingLink },
  ]);
  const secDir = path.join(ws, '.secrets');
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(path.join(secDir, 'note.md'), 'SECRET_JUNCTION_CANARY_77\n', 'utf8');
  const secLink = path.join(ws, 'innocent-link');
  fs.symlinkSync(secDir, secLink, linkType);
  const regSecLink = makeReg('reg-sec-link.json', [{ ...baseDesc, root: secLink }]);
  const specDangling = path.join(ws, 'spec-dangling.json');
  fs.writeFileSync(specDangling, JSON.stringify({
    vaults: [{ vault_id: 'd1', root: danglingLink }],
  }), 'utf8');
  const specEscape = path.join(ws, 'spec-escape.json');
  fs.writeFileSync(specEscape, JSON.stringify({
    vaults: [{ vault_id: 'e1', root: rootLink }],
  }), 'utf8');

  const msgs = await runMcp([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regRootEscape, from: 'home', query: 'OUTSIDE_CANARY' },
    } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'aperture_vault_list',
      arguments: { registry: regRootEscape },
    } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regCompEscape, from: 'home', query: 'OUTSIDE_COMP_CANARY' },
    } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regDanglingRoot, from: 'home', query: 'HOME_SAFE' },
    } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regDanglingComp, from: 'home', query: 'HOME_SAFE' },
    } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: {
      name: 'aperture_vault_discover',
      arguments: { spec: specDangling },
    } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
      name: 'aperture_vault_discover',
      arguments: { spec: specEscape },
    } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regNestedEscape, from: 'home', query: 'OUTSIDE_CANARY' },
    } },
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regDanglingNested, from: 'home', query: 'HOME_SAFE' },
    } },
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: {
      name: 'aperture_vault_assemble',
      arguments: { registry: regSecLink, from: 'home', query: 'SECRET_JUNCTION_CANARY' },
    } },
  ], { args: ['--vault-tools'], cwd: ws });

  const dump = JSON.stringify(msgs);
  assert.equal(dump.includes('OUTSIDE_CANARY_NEVER_ALLOWED'), false);
  assert.equal(dump.includes('OUTSIDE_COMP_CANARY_99'), false);
  assert.equal(dump.includes('SECRET_JUNCTION_CANARY_77'), false);
  for (const m of msgs) assert.ok(m.error, `expected denial for id=${m.id}: ${JSON.stringify(m)}`);
  assert.match(msgs[0].error.message, /outside workspace root/);
  assert.match(msgs[1].error.message, /outside workspace root/);
  assert.match(msgs[2].error.message, /outside workspace root/);
  assert.match(msgs[3].error.message, /dangling symlink/);
  assert.match(msgs[4].error.message, /dangling symlink/);
  assert.match(msgs[5].error.message, /dangling/);
  assert.match(msgs[6].error.message, /escapes allowedRoots|outside workspace root/);
  assert.match(msgs[7].error.message, /outside workspace root/);
  assert.match(msgs[8].error.message, /dangling symlink/);
  assert.match(msgs[9].error.message, /sensitive target/);

  fs.rmSync(outer, { recursive: true, force: true });
});
