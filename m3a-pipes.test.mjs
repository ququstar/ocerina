import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256 } from './contracts.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm3a-pipes-'));
const companion = path.join(root, 'vault');
const cli = path.resolve('m1-5-companion.mjs');

const runPipe = (name, args) =>
  JSON.parse(execFileSync(process.execPath, [path.resolve('pipes', name), ...args], { windowsHide: true, encoding: 'utf8' }));
const runCli = (args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, encoding: 'utf8' }));
const runFail = (script, args, pattern) => {
  try {
    execFileSync(process.execPath, [script, ...args], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    assert.equal(e.status, 1, 'CLI should exit with status 1');
    assert.match(String(e.stderr), pattern);
    return;
  }
  assert.fail('CLI should have failed');
};
const git = (args, cwd) => execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8' });
const commitAll = (cwd, message) =>
  git(['-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid', 'commit', '--quiet', '-m', message], cwd);
const write = (file, text) => {
  fs.writeFileSync(file, text, 'utf8');
  return file;
};
const future = () => new Date(Date.now() + 60000).toISOString();

function assertEnvelope(env, pipe) {
  assert.equal(env.schema_version, 'm3-pipe-v0', `${pipe}: schema version`);
  assert.equal(env.pipe, pipe);
  assert.ok(['ok', 'degraded', 'idle'].includes(env.status), `${pipe}: status enum`);
  assert.equal(typeof env.degraded, 'boolean');
  assert.equal(env.degraded, env.status === 'degraded', `${pipe}: degraded mirrors status`);
  assert.ok(!Number.isNaN(Date.parse(env.captured_at)), `${pipe}: captured_at is ISO-8601`);
  assert.ok(!Number.isNaN(Date.parse(env.expires_at)), `${pipe}: expires_at is ISO-8601`);
  assert.ok(Date.parse(env.expires_at) > Date.parse(env.captured_at), `${pipe}: expires after capture`);
  assert.match(env.scope, /^(public|member\/[^/]+|task\/[^/]+\/[^/]+|branch\/[^/]+)$/);
  assert.ok(['ring0_local', 'ring1_workspace', 'ring2_external'].includes(env.trust));
  assert.equal(typeof env.source_uri, 'string');
  assert.ok(Array.isArray(env.items));
  const { content_hash: hash, ...rest } = env;
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, sha256(rest), `${pipe}: content_hash covers canonical body`);
}

// ---------------------------------------------------------------------------
// 1. p1-env-tool.mjs: read-only environment, safe file tails, tri-state channels.
// ---------------------------------------------------------------------------
const p1dir = path.join(root, 'p1');
fs.mkdirSync(p1dir, { recursive: true });
const appLog = write(path.join(p1dir, 'app.log'), Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n') + '\n');
const envFile = write(path.join(p1dir, '.env'), 'DB_PASSWORD=hunter2\n');
const tokenFile = write(path.join(p1dir, 'svc_token.json'), '{"token":"abc"}');
const channelState = write(
  path.join(p1dir, 'channels.json'),
  JSON.stringify([
    { name: 'quiet-sync', reachable: true, has_traffic: false },
    { name: 'dead-relay', reachable: false, error: 'connect refused' },
    { name: 'declared-live', state: 'reachable' },
  ]),
);

const p1 = runPipe('p1-env-tool.mjs', ['--file', appLog, '--tail-lines', '3', '--channel-state', channelState]);
assertEnvelope(p1, 'p1');
assert.equal(p1.status, 'ok');
assert.equal(p1.trust, 'ring1_workspace');
const runtimes = p1.items.filter((x) => x.kind === 'runtime');
assert.deepEqual(runtimes.map((x) => x.tool), ['node', 'git']);
for (const r of runtimes) {
  assert.equal(typeof r.latency_ms, 'number');
  assert.ok(r.latency_ms >= 0 && r.latency_ms < 60000, `latency_ms plausible: ${r.latency_ms}`);
  assert.equal(r.available, true);
}
const p1File = p1.items.find((x) => x.kind === 'file');
assert.equal(p1File.exists, true);
assert.equal(p1File.size, fs.statSync(appLog).size);
assert.equal(p1File.mtime_ms, Math.round(fs.statSync(appLog).mtimeMs));
assert.equal(p1File.sha256, sha256(fs.readFileSync(appLog, 'utf8')));
assert.deepEqual(p1File.tail_lines, ['line-27', 'line-28', 'line-29']);
const channels = p1.items.filter((x) => x.kind === 'channel');
assert.deepEqual(channels.map((x) => x.name), ['quiet-sync', 'dead-relay', 'declared-live']);
assert.deepEqual(channels.map((x) => x.state), ['idle_no_traffic', 'unreachable_error', 'reachable']);
assert.notEqual(channels[0].state, channels[1].state, 'idle_no_traffic must not be conflated with unreachable_error');

const p1Denied = runPipe('p1-env-tool.mjs', ['--file', envFile, '--file', tokenFile]);
assertEnvelope(p1Denied, 'p1');
assert.equal(p1Denied.status, 'degraded');
for (const item of p1Denied.items.filter((x) => x.kind === 'file')) {
  assert.equal(item.denied, 'sensitive-target');
  assert.equal(item.readable, false);
  assert.ok(!('sha256' in item) && !('size' in item) && !('tail_lines' in item), 'no bytes leaked for denied files');
}

const escapeDir = path.join(root, 'escape');
fs.mkdirSync(escapeDir, { recursive: true });
const p1Escape = runPipe('p1-env-tool.mjs', ['--file', path.join(escapeDir, 'plain.txt'), '--allow-dir', p1dir]);
const escaped = p1Escape.items.find((x) => x.kind === 'file');
assert.equal(escaped.denied, 'outside-allow-dir');

const p1BadUrl = runPipe('p1-env-tool.mjs', [
  '--probe-url', 'http://user:pw@example.com/hooks',
  '--probe-url', 'https://example.com/cb?token=xyz',
]);
assert.equal(p1BadUrl.status, 'degraded');
const deniedUrls = p1BadUrl.items.filter((x) => x.kind === 'channel');
assert.equal(deniedUrls.length, 2);
for (const item of deniedUrls) {
  assert.equal(item.denied, 'invalid-endpoint');
  assert.equal(item.url_origin, undefined, 'userinfo/sensitive-query endpoints must not be probed');
}

// ---------------------------------------------------------------------------
// 2. p0-session.mjs: gated Echo x Refute self-referential proposals.
// ---------------------------------------------------------------------------
const assertion = {
  id: 'goal-anchor',
  status: 'asserted',
  anchor: true,
  trust: 'ring1_workspace',
  epoch: 2,
  content: 'deliver m3a pipes',
  expires_at: future(),
};
const assertionHash = sha256(assertion.content);
const p0Run = (envelope) => {
  const file = write(path.join(root, `p0-${Math.random().toString(36).slice(2)}.json`), JSON.stringify(envelope));
  const env = runPipe('p0-session.mjs', ['--input', file]);
  assertEnvelope(env, 'p0');
  return env;
};
const proposalsOf = (env) => env.items.filter((x) => x.kind === 'echo_proposal' || x.kind === 'refute_proposal');
const reviewOf = (env, id) => env.items.find((x) => x.kind === 'assertion_review' && x.id === id);

const p0Echo = p0Run({
  task: 'deliver m3a pipes', round: 7, compacted: true, history_depth: 3, epoch: 4,
  assertions: [assertion], new_evidence: [],
});
assert.equal(p0Echo.trust, 'ring0_local');
const echo = p0Echo.items.find((x) => x.kind === 'echo_proposal');
assert.ok(echo, 'compacted round must yield an echo_proposal');
assert.ok(echo.reasons.includes('compacted'));
assert.equal(echo.reassert_original_text, false, 'echo must not blindly resubmit the original text');
assert.deepEqual(echo.focus.map((f) => f.id), ['goal-anchor']);

const p0Long = p0Run({
  task: 'hold focus', round: 9, compacted: false, history_depth: 12, epoch: 4,
  assertions: [assertion], new_evidence: [],
});
const echoLong = p0Long.items.find((x) => x.kind === 'echo_proposal');
assert.ok(echoLong.reasons.includes('long_history'));
assert.deepEqual(echoLong.focus.map((f) => f.content_hash), [assertionHash], 'long history surfaces the anchor focus');

const hardEvidence = {
  assertion_id: 'goal-anchor',
  against_hash: assertionHash,
  evidence_refs: ['commit-abc123'],
  source: 'tested',
  trust: 'ring2_external',
  epoch: 5,
  reason: 'superseding requirement landed',
  strength: 'hard',
};
const ghostEvidence = {
  assertion_id: 'ghost',
  against_hash: 'ff',
  evidence_refs: ['x'],
  source: 'tested',
  trust: 'ring1_workspace',
  epoch: 1,
  reason: 'r',
};
const p0Refute = p0Run({
  task: 'audit', round: 2, compacted: false, history_depth: 1, epoch: 5,
  assertions: [assertion], new_evidence: [hardEvidence],
});
const refute = p0Refute.items.find((x) => x.kind === 'refute_proposal');
assert.equal(refute.verdict, 'refuted');
assert.equal(refute.trust_meet, 'ring2_external');
assert.equal(reviewOf(p0Refute, 'goal-anchor').status, 'refuted', 'review flips after a hard refutation');

const plainEvidence = (extra) => ({
  task: 'audit', round: 2, compacted: false, history_depth: 1, epoch: 5,
  assertions: [{ ...assertion, anchor: false }], new_evidence: [], ...extra,
});

const p0NoRefs = p0Run(plainEvidence({ new_evidence: [{ ...hardEvidence, evidence_refs: undefined }] }));
const soft = p0NoRefs.items.find((x) => x.kind === 'refute_proposal');
assert.equal(soft.verdict, 'possible_conflict', 'missing evidence_refs downgrades to possible_conflict');
assert.ok(soft.reason.includes('evidence_refs'));
assert.equal(soft.trust_meet, undefined, 'downgraded conflicts must not compute trust_meet');

const p0Weak = p0Run(plainEvidence({ new_evidence: [{ ...hardEvidence, strength: 'speculative' }] }));
assert.equal(p0Weak.items.find((x) => x.kind === 'refute_proposal').verdict, 'possible_conflict');

const p0WrongHash = p0Run(plainEvidence({ new_evidence: [{ ...hardEvidence, against_hash: sha256('unrelated') }] }));
assert.equal(p0WrongHash.items.find((x) => x.kind === 'refute_proposal').verdict, 'inconclusive');
assert.equal(p0WrongHash.items.find((x) => x.kind === 'refute_proposal').reason, 'hash-mismatch');

const p0NoTarget = p0Run(plainEvidence({
  new_evidence: [ghostEvidence],
}));
const ghost = p0NoTarget.items.find((x) => x.kind === 'refute_proposal');
assert.equal(ghost.verdict, 'inconclusive');
assert.equal(ghost.reason, 'unknown-assertion');

const p0Expired = p0Run({
  task: 'audit', compacted: true, assertions: [
    { ...assertion, id: 'revoked-one', revoked: true },
    { ...assertion, id: 'gone-one', expires_at: '2020-01-01T00:00:00.000Z' },
  ],
  new_evidence: [],
});
assert.equal(reviewOf(p0Expired, 'revoked-one').anchor_eligible, false);
assert.ok(reviewOf(p0Expired, 'gone-one').notes.includes('expired'));
assert.equal(reviewOf(p0Expired, 'gone-one').status, 'stale');
const expiredEcho = p0Expired.items.find((x) => x.kind === 'echo_proposal');
assert.deepEqual(expiredEcho.focus, [], 'revoked/expired anchors cannot be echoed');
let failClosed = null;
try {
  p0Run({ task: 'x', assertions: [{ id: 'a', status: 'daydream' }], new_evidence: [] });
} catch (e) {
  failClosed = String(e.stderr ?? e.message);
}
assert.match(String(failClosed), /invalid assertion status/, 'unknown assertion status must fail closed');

const floodEnvelope = {
  task: 'audit', compacted: true, history_depth: 20, epoch: 9, assertions: [assertion],
  new_evidence: Array.from({ length: 5 }, (_, i) => ({ ...hardEvidence, reason: `conflict-${i}` })),
};
const p0Flood = p0Run(floodEnvelope);
assert.equal(proposalsOf(p0Flood).length, 3, 'hard cap of 3 proposals per round');
const ids = proposalsOf(p0Flood).map((x) => x.proposal_id);
assert.ok(ids.every((id) => typeof id === 'string' && id.includes(':')));

const duplicateConflict = { ...hardEvidence, strength: 'suspected' };
const p0Dedup = p0Run(plainEvidence({ new_evidence: [duplicateConflict, { ...duplicateConflict }] }));
assert.equal(
  p0Dedup.items.filter((x) => x.kind === 'refute_proposal').length,
  1,
  'content_hash dedup collapses identical conflicts',
);

const p0Cooldown = p0Run({ ...floodEnvelope, new_evidence: [floodEnvelope.new_evidence[0]], cooldown_ids: ids });
assert.equal(p0Cooldown.status, 'idle');
assert.equal(proposalsOf(p0Cooldown).length, 0, 'cooled-down proposal ids must not be re-proposed');

// ---------------------------------------------------------------------------
// 3. p3-repo.mjs: repo archaeology, graceful non-git fallback, O(1) drift.
// ---------------------------------------------------------------------------
const p3repo = path.join(root, 'p3-repo');
fs.mkdirSync(p3repo, { recursive: true });
git(['init', '--quiet'], p3repo);
write(path.join(p3repo, 'notes.md'), '# notes\n');
git(['add', 'notes.md'], p3repo);
commitAll(p3repo, 'seed commit');
const p3git = runPipe('p3-repo.mjs', ['--dir', p3repo]);
assertEnvelope(p3git, 'p3');
assert.equal(p3git.status, 'ok');
const repoFacts = p3git.items.find((x) => x.kind === 'git_repo');
assert.match(repoFacts.head, /^[0-9a-f]{40}$/);
assert.equal(repoFacts.dirty, false);
assert.deepEqual(repoFacts.commits, [{ hash: repoFacts.head, subject: 'seed commit' }]);
assert.equal(repoFacts.tracked_files, 1);
write(path.join(p3repo, 'notes.md'), '# notes changed\n');
const p3dirty = runPipe('p3-repo.mjs', ['--dir', p3repo]);
assert.equal(p3dirty.items.find((x) => x.kind === 'git_repo').dirty, true);
const afterScan = fs.readFileSync(path.join(p3repo, 'notes.md'), 'utf8');
assert.ok(afterScan.includes('changed'), 'p3 must never write into the scanned repo');

const p3plain = path.join(root, 'p3-plain');
fs.mkdirSync(path.join(p3plain, 'src'), { recursive: true });
write(path.join(p3plain, 'README.md'), '# plain\n');
write(path.join(p3plain, 'src', 'a.txt'), 'alpha');
const p3PlainEnv = runPipe('p3-repo.mjs', ['--dir', p3plain]);
const dirScan = p3PlainEnv.items.find((x) => x.kind === 'dir_scan');
assert.equal(dirScan.file_count, 2);
assert.equal(dirScan.empty_dir, false);
assert.equal(dirScan.empty_dir_not_abandoned, false);
const readme = dirScan.key_files.find((x) => x.path === 'README.md');
assert.equal(readme.sha256, sha256('# plain\n'));

const p3empty = path.join(root, 'p3-empty');
fs.mkdirSync(p3empty, { recursive: true });
const emptyScan = runPipe('p3-repo.mjs', ['--dir', p3empty]).items.find((x) => x.kind === 'dir_scan');
assert.equal(emptyScan.empty_dir, true);
assert.equal(emptyScan.empty_dir_not_abandoned, true, 'an empty directory is not evidence of abandonment');

const p3base = path.join(root, 'p3-baseline-target');
fs.mkdirSync(p3base, { recursive: true });
const record = (name) => {
  const stat = fs.statSync(path.join(p3base, name));
  return {
    path: name,
    size: stat.size,
    mtime_ms: Math.round(stat.mtimeMs),
    sha256: sha256(fs.readFileSync(path.join(p3base, name), 'utf8')),
  };
};
write(path.join(p3base, 'a.txt'), 'version one');
write(path.join(p3base, 'b.txt'), 'doomed');
write(path.join(p3base, 'c.txt'), 'steady');
const baselineFile = write(
  path.join(root, 'p3-baseline.json'),
  JSON.stringify({ files: ['a.txt', 'b.txt', 'c.txt'].map(record) }),
);
write(path.join(p3base, 'a.txt'), 'version two with different length');
fs.rmSync(path.join(p3base, 'b.txt'));
const drift = runPipe('p3-repo.mjs', ['--dir', p3base, '--baseline', baselineFile]);
assertEnvelope(drift, 'p3');
const byPath = new Map(drift.items.filter((x) => x.kind === 'baseline_check').map((x) => [x.path, x]));
assert.equal(byPath.get('a.txt').status, 'drifted');
assert.equal(byPath.get('a.txt').current.sha256, sha256('version two with different length'));
assert.equal(byPath.get('b.txt').status, 'provenance_only');
assert.equal(byPath.get('b.txt').baseline.sha256, sha256('doomed'), 'deleted files keep provenance tombstones');
assert.equal(byPath.get('c.txt').status, 'clean');

const sensitiveDir = path.join(root, 'id_rsa');
fs.mkdirSync(sensitiveDir, { recursive: true });
runFail(path.resolve('pipes', 'p3-repo.mjs'), ['--dir', sensitiveDir], /sensitive-target/);

// ---------------------------------------------------------------------------
// 4. End-to-end: m1-5-companion.mjs scan --run-pipes with policy allow-list.
// ---------------------------------------------------------------------------
const business = path.join(root, 'business');
fs.mkdirSync(business, { recursive: true });
git(['init', '--quiet'], business);
write(path.join(business, 'keep.txt'), 'business payload\n');
git(['add', 'keep.txt'], business);
commitAll(business, 'biz seed');
const p0Input = write(
  path.join(root, 'p0-envelope.json'),
  JSON.stringify({
    task: 'e2e round', round: 1, compacted: true, history_depth: 14, epoch: 2,
    assertions: [assertion], new_evidence: [],
  }),
);
const p1SafeFile = write(path.join(root, 'telemetry.log'), 'tick\n');
const policyFile = write(
  path.join(root, 'aperture.policy.json'),
  JSON.stringify({ allow_dirs: [root], pipes: ['p0', 'p1', 'p3'], max_privilege: 'P1' }),
);
const partialPolicyFile = write(
  path.join(root, 'policy-p0p1.json'),
  JSON.stringify({ allow_dirs: [root], pipes: ['p0', 'p1'] }),
);

runCli(['init', '--business', business, '--companion', companion]);

const plainScan = runCli(['scan', '--business', business, '--companion', companion]);
assert.equal(plainScan.pipes, undefined, 'scan without --run-pipes stays backward compatible');
assert.equal(plainScan.evidence, undefined);
assert.equal(plainScan.capability.capability, 'full');
assert.deepEqual(plainScan.capability.missing_pipes, []);

const before = fs.readdirSync(business).sort();
const scanE2E = runCli([
  'scan', '--business', business, '--companion', companion, '--policy', policyFile,
  '--run-pipes', '--p0-input', p0Input, '--p1-file', p1SafeFile,
]);
assert.equal(scanE2E.pipes.p0.status, 'ok');
assert.equal(scanE2E.pipes.p1.status, 'ok');
assert.equal(scanE2E.pipes.p3.status, 'ok');
assert.equal(scanE2E.capability.capability, 'full');
assert.deepEqual(scanE2E.capability.missing_pipes, []);
assert.ok(scanE2E.business_clean, 'business repo stays clean through --run-pipes');
for (const pipe of ['p0', 'p1', 'p3']) {
  assert.ok(scanE2E.evidence.some((e) => e.pipe === pipe && e.content_hash && e.trust), `evidence summary for ${pipe}`);
}
assert.equal(fs.readdirSync(business).sort().join(), before.join(), 'zero writes into the business repo');
assert.equal(git(['status', '--porcelain'], business).trim(), '');
const scanLog = path.join(companion, 'companion.log.jsonl');
const logLines = fs.readFileSync(scanLog, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
const logged = logLines.at(-1);
assert.equal(logged.operation, 'scan');
assert.ok(Array.isArray(logged.evidence), 'scan log carries evidence array');
assert.ok(logged.evidence.some((e) => e.pipe === 'p3'), 'scan log records p3 pipe evidence');

for (const doomed of ['p0', 'p1', 'p3']) {
  const cut = runCli([
    'scan', '--business', business, '--companion', companion, '--policy', policyFile,
    '--run-pipes', '--p0-input', p0Input, '--p1-file', p1SafeFile, '--disable-pipe', doomed,
  ]);
  assert.equal(cut.capability.capability, 'degraded', `disabling ${doomed} must degrade explicitly`);
  assert.deepEqual(cut.capability.missing_pipes, [doomed]);
  assert.equal(cut.pipes[doomed].status, 'disabled');
  assert.ok(cut.evidence.every((e) => e.pipe !== doomed));
}

const policyCut = runCli([
  'scan', '--business', business, '--companion', companion, '--policy', partialPolicyFile,
  '--run-pipes', '--p0-input', p0Input, '--p1-file', p1SafeFile,
]);
assert.deepEqual(policyCut.capability.missing_pipes, ['p3'], 'policy.pipes intersects the runnable pipes');
assert.equal(policyCut.pipes.p3.status, 'disabled');
assert.equal(policyCut.capability.capability, 'degraded');

const p1Crash = runCli([
  'scan', '--business', business, '--companion', companion, '--policy', policyFile,
  '--run-pipes', '--p0-input', p0Input, '--p1-file', envFile,
]);
assert.equal(p1Crash.pipes.p1.status, 'degraded', 'a sensitive p1 file degrades p1 without crashing scan');
assert.ok(p1Crash.capability.missing_pipes.includes('p1'));
assert.equal(p1Crash.capability.capability, 'degraded');
assert.equal(p1Crash.pipes.p0.status, 'ok', 'sibling pipes still run');

const p0Crash = runCli(['scan', '--business', business, '--companion', companion, '--run-pipes']);
assert.equal(p0Crash.pipes.p0.status, 'failed');
assert.ok(p0Crash.capability.missing_pipes.includes('p0'), 'p0 without --p0-input fails closed, not crashes');

console.log(JSON.stringify({ ok: true, m3a_pipes: true, root, evidence_total: scanE2E.evidence.length }, null, 2));
