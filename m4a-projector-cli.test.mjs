import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256 } from './contracts.mjs';
import { IsolationStore } from './m1-isolation.mjs';
import {
  loadSeenHashes,
  projectFrame,
  recordSeenHashes,
  renderTextFrame,
} from './projector.mjs';

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.join(REPO_ROOT, 'bin', 'aperture.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotMtimes(rootDir) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        out[rel] = fs.statSync(full).mtimeMs;
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return out;
}

// 1. Stale lock recovery, active lock rejection, and quarantine idempotence.
{
  const dir = makeTempDir('m4a-lock-');
  const walFile = path.join(dir, 'control.wal.jsonl');
  const lockFile = walFile + '.lock';
  fs.writeFileSync(
    lockFile,
    canonicalJson({ pid: 99999999, created_at: Date.now() - 60000 }) + '\n',
    'utf8',
  );

  const store = new IsolationStore({
    directory: dir,
    agent_id: 'a',
    instance_id: 'i1',
    task_id: 't',
    session_id: 's',
  });
  const revoked = store.revoke('ghost-instance');
  assert.equal(revoked.type, 'revoke');
  assert.equal(fs.existsSync(lockFile), false, 'lock must be cleaned up after write');

  const walLines = fs.readFileSync(walFile, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const recovery = walLines.find((r) => r.type === 'stale_lock_recovered');
  assert.ok(recovery, 'stale_lock_recovered audit event must be written to WAL');
  assert.equal(recovery.lock, 'control.wal.jsonl.lock');
  assert.equal(recovery.stale_pid, 99999999);
  assert.ok(Number.isFinite(recovery.recovered_at));

  // Active lock (live PID + fresh timestamp) must still throw busy.
  fs.writeFileSync(
    lockFile,
    canonicalJson({ pid: process.pid, created_at: Date.now() }) + '\n',
    'utf8',
  );
  assert.throws(
    () => store.revoke('should-fail'),
    /shared control WAL busy/,
  );
  fs.unlinkSync(lockFile);

  // Quarantine must not duplicate on repeated refreshControl() calls.
  const qDir = makeTempDir('m4a-quarantine-');
  const qWal = path.join(qDir, 'control.wal.jsonl');
  const qRecord = { type: 'quarantine', reason: 'conflicting-shard', hashes: ['a', 'b'] };
  fs.writeFileSync(qWal, canonicalJson(qRecord) + '\n', 'utf8');
  const qStore = new IsolationStore({
    directory: qDir,
    agent_id: 'a',
    instance_id: 'i1',
    task_id: 't',
    session_id: 's',
  });
  assert.equal(qStore.quarantine.length, 1);
  for (let i = 0; i < 3; i += 1) qStore.refreshControl();
  assert.equal(qStore.quarantine.length, 1, 'refreshControl must reset quarantine cleanly');
}

// 2. Projector warm/cold dual lenses, IOR tombstones, focus_only, and budget truncation.
{
  const seenHash = sha256('already-read-item');
  const refuteHash = sha256('refute-proposal-1');
  const driftHash = sha256('drifted-file-1');
  const absenceHash = sha256('external-unchecked-1');
  const pinHash = sha256('human-pin-1');
  const policyHash = sha256('sample-policy');

  const cleanScan = {
    epoch: 2,
    policy: { policy_hash: policyHash },
    capability: { missing_pipes: [] },
    pipes: {
      p1: { status: 'ok' },
      p3: { status: 'ok' },
      p5: { status: 'ok' },
    },
    evidence: [
      { pipe: 'p1', kind: 'runtime', content_hash: seenHash, label: 'node ok' },
    ],
  };

  const cleanProj = projectFrame({
    scanResult: cleanScan,
    state: { epoch: 2, frames: [] },
    lens: 'warm',
    seenHashes: [seenHash],
  });
  assert.equal(cleanProj.clean, true);
  assert.equal(cleanProj.tombstones.length, 1);
  assert.equal(cleanProj.tombstones[0], `✓ p1:runtime ${seenHash.slice(0, 6)}`);
  const cleanText = renderTextFrame(cleanProj);
  assert.equal(cleanText.split('\n').length, 1);
  assert.equal(cleanText, 'aperture: clean (epoch=2, pipes=3/3, lens=warm)');

  const noisyScan = {
    epoch: 3,
    policy: { policy_hash: policyHash },
    capability: { missing_pipes: ['p2'] },
    pipes: {
      p0: { status: 'ok' },
      p1: { status: 'ok' },
      p2: { status: 'degraded' },
      p3: { status: 'ok' },
      p5: { status: 'ok' },
    },
    evidence: [
      { pipe: 'p5', kind: 'human_pin', content_hash: pinHash, label: 'owner rule' },
      { pipe: 'p0', kind: 'refute_proposal', content_hash: refuteHash, label: 'check claim' },
      { pipe: 'p3', kind: 'baseline_check', status: 'drifted', content_hash: driftHash, path: 'a.txt' },
      { pipe: 'p2', kind: 'external_unchecked', content_hash: absenceHash, label: 'remote' },
      { pipe: 'p1', kind: 'runtime', content_hash: seenHash, label: 'node ok' },
    ],
  };

  const warmProj = projectFrame({
    scanResult: noisyScan,
    state: { epoch: 3, frames: [] },
    lens: 'warm',
    mode: 'default',
    seenHashes: [seenHash],
  });
  assert.equal(warmProj.clean, false);
  assert.ok(warmProj.text.includes('[ANCHOR]'));
  assert.ok(warmProj.text.includes('[DELTA / ALERT]'));
  assert.ok(warmProj.text.includes('refute_proposal'));
  assert.ok(warmProj.text.includes('drifted'));
  assert.ok(warmProj.text.includes('[ABSENCE]'));
  assert.ok(warmProj.text.includes('external_unchecked'));
  assert.ok(warmProj.text.includes('[IOR ✓]'));
  assert.ok(warmProj.text.includes(`✓ p1:runtime ${seenHash.slice(0, 6)}`));

  const focusProj = projectFrame({
    scanResult: noisyScan,
    state: { epoch: 3, frames: [] },
    lens: 'warm',
    mode: 'focus_only',
    seenHashes: [seenHash],
  });
  assert.equal(focusProj.anchor.length, 0);
  assert.equal(focusProj.text.includes('[ANCHOR]'), false);
  assert.ok(focusProj.text.includes('[DELTA / ALERT]'));

  const coldProj = projectFrame({
    scanResult: noisyScan,
    state: { epoch: 3, frames: [] },
    lens: 'cold',
    seenHashes: [seenHash],
  });
  assert.equal(coldProj.tombstones.length, 0);
  assert.equal(coldProj.text.includes('[IOR ✓]'), false);
  assert.ok(coldProj.text.includes('[ANCHOR]'));
  assert.ok(coldProj.text.includes(seenHash.slice(0, 6)));
  assert.ok(coldProj.text.includes(refuteHash.slice(0, 6)));

  const tightProj = projectFrame({
    scanResult: noisyScan,
    state: { epoch: 3, frames: [] },
    lens: 'cold',
    maxTokens: 20,
  });
  assert.equal(tightProj.truncated, true);
  assert.ok(tightProj.text.includes('[truncated]'));

  const seenDir = makeTempDir('m4a-seen-');
  assert.deepEqual(loadSeenHashes(seenDir), []);
  const saved = recordSeenHashes(seenDir, [refuteHash, seenHash, seenHash]);
  assert.equal(saved.length, 2);
  assert.deepEqual(loadSeenHashes(seenDir), saved);
}

// 3. Zero-config bin/aperture.mjs end-to-end subprocess test.
{
  const apertureHome = makeTempDir('m4a-home-');
  const businessDir = makeTempDir('m4a-biz-');
  const env = { ...process.env, APERTURE_HOME: apertureHome };
  const runCli = (args) =>
    execFileSync(process.execPath, [CLI_BIN, ...args], { windowsHide: true,
      cwd: businessDir,
      env,
      encoding: 'utf8',
    });

  execFileSync('git', ['init', '--quiet'], { windowsHide: true, cwd: businessDir });
  fs.writeFileSync(path.join(businessDir, 'hello.txt'), 'hello aperture\n', 'utf8');
  const expectedVault = path.join(
    apertureHome,
    'vaults',
    sha256(path.resolve(businessDir)).slice(0, 12),
  );

  const initOut = JSON.parse(runCli(['init']));
  assert.equal(initOut.operation, 'init');
  assert.equal(path.resolve(initOut.companion_root), path.resolve(expectedVault));
  assert.equal(initOut.policy, 'default-readonly');
  assert.equal(initOut.policy_source, 'default-readonly');
  assert.ok(initOut.policy_preview);

  // Business dir must remain unpolluted.
  const bizEntries = fs.readdirSync(businessDir).filter((name) => name !== '.git').sort();
  assert.deepEqual(bizEntries, ['hello.txt']);

  const scanOut = JSON.parse(runCli(['scan']));
  assert.equal(scanOut.operation, 'scan');
  assert.equal(scanOut.policy_source, 'default-readonly');
  assert.ok(['ok', 'idle'].includes(scanOut.pipes.p1.status), `unexpected p1: ${scanOut.pipes.p1.status}`);
  assert.ok(['ok', 'idle'].includes(scanOut.pipes.p3.status), `unexpected p3: ${scanOut.pipes.p3.status}`);
  assert.ok(['ok', 'idle'].includes(scanOut.pipes.p5.status), `unexpected p5: ${scanOut.pipes.p5.status}`);

  const vaultBefore = snapshotMtimes(expectedVault);
  const bizBefore = snapshotMtimes(businessDir);

  const warmText = runCli(['view', '--lens', 'warm']);
  assert.ok(warmText.length > 0);
  const coldText = runCli(['view', '--lens', 'cold']);
  assert.ok(coldText.includes('[ANCHOR]'));
  const viewJson = JSON.parse(runCli(['view', '--json']));
  assert.equal(viewJson.policy_source, 'default-readonly');
  assert.equal(typeof viewJson.projection_hash, 'string');
  assert.equal(viewJson.projection_hash.length, 64);

  const replayOut = JSON.parse(runCli(['replay']));
  assert.equal(replayOut.operation, 'replay');

  const vaultAfter = snapshotMtimes(expectedVault);
  const bizAfter = snapshotMtimes(businessDir);
  assert.deepEqual(vaultAfter, vaultBefore, 'view/replay must be strictly read-only on vault');
  assert.deepEqual(bizAfter, bizBefore, 'view/replay must be strictly read-only on business dir');

  // Two-step signing boundary: plan must never create aperture.policy.json; only approve --save does.
  const activePolicyFile = path.join(expectedVault, 'aperture.policy.json');
  const candidatePolicyFile = path.join(expectedVault, 'policy.candidate.json');
  assert.equal(fs.existsSync(activePolicyFile), false);

  const planOut = JSON.parse(runCli(['plan']));
  assert.equal(planOut.operation, 'plan');
  assert.equal(planOut.policy_source, 'default-readonly');
  assert.equal(fs.existsSync(candidatePolicyFile), true, 'candidate policy should be staged');
  assert.equal(fs.existsSync(activePolicyFile), false, 'plan must not write aperture.policy.json');

  const viewAfterPlan = JSON.parse(runCli(['view', '--json']));
  assert.equal(viewAfterPlan.policy_source, 'default-readonly');

  const approveOut = JSON.parse(runCli(['approve', '--plan-hash', planOut.plan_hash, '--save']));
  assert.equal(approveOut.operation, 'approve');
  assert.equal(approveOut.status, 'approved');
  assert.equal(fs.existsSync(activePolicyFile), true, 'approve --save must persist aperture.policy.json');

  const viewAfterApprove = JSON.parse(runCli(['view', '--json']));
  assert.equal(viewAfterApprove.policy_source, 'companion');

  // Re-scan after approve: verify epoch=1, dense summary facts, and opening evidence by 6-char hash.
  runCli(['scan']);
  const coldDense = runCli(['view', '--lens', 'cold']);
  assert.ok(coldDense.includes('epoch=1'), `expected epoch=1 in cold view:\n${coldDense}`);
  assert.ok(coldDense.includes('branch='), `expected git branch summary in cold view:\n${coldDense}`);
  assert.ok(coldDense.includes('node v'), `expected node runtime version in cold view:\n${coldDense}`);

  const denseJson = JSON.parse(runCli(['view', '--lens', 'cold', '--json']));
  const gitItem = denseJson.items.find((it) => it.pipe === 'p3' && it.kind === 'git_repo');
  assert.ok(gitItem && gitItem.hash6, 'p3:git_repo item should expose 6-char hash');
  const openedEv = JSON.parse(runCli(['open', gitItem.hash6]));
  assert.equal(openedEv.operation, 'open');
  assert.equal(openedEv.pipe, 'p3');
  assert.ok(openedEv.detail && typeof openedEv.detail.branch === 'string');
}

console.log('m4a-projector-cli ok');
