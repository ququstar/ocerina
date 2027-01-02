import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256 } from './contracts.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm3b-pipes-'));
const cli = path.resolve('m1-5-companion.mjs');
const pipeFile = (name) => path.resolve('pipes', name);
const runPipe = (name, args) =>
  JSON.parse(execFileSync(process.execPath, [pipeFile(name), ...args], { windowsHide: true, encoding: 'utf8' }));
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
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
};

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
// 1. p3-repo.mjs: unborn HEAD (fresh git init, zero commits) is a valid state, not degradation.
// ---------------------------------------------------------------------------
const unborn = path.join(root, 'p3-unborn');
fs.mkdirSync(unborn, { recursive: true });
git(['init', '--quiet'], unborn);
write(path.join(unborn, 'seed.txt'), 'staged but never committed\n');
const p3Unborn = runPipe('p3-repo.mjs', ['--dir', unborn]);
assertEnvelope(p3Unborn, 'p3');
assert.equal(p3Unborn.status, 'ok', 'unborn HEAD must not degrade p3');
assert.equal(p3Unborn.degraded, false);
const unbornFacts = p3Unborn.items.find((x) => x.kind === 'git_repo');
assert.equal(unbornFacts.unborn_head, true);
assert.equal(unbornFacts.head, null);
assert.deepEqual(unbornFacts.commits, []);
assert.equal(unbornFacts.tracked_files, 0);
assert.equal(typeof unbornFacts.branch, 'string');
const unbornScan = p3Unborn.items.find((x) => x.kind === 'dir_scan');
assert.ok(unbornScan, 'unborn HEAD must still carry a dir_scan');
assert.equal(unbornScan.file_count, 1);
git(['add', 'seed.txt'], unborn);
const commitTester = (cwd, msg) =>
  git(['-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid', 'commit', '--quiet', '-m', msg], cwd);
commitTester(unborn, 'first commit');
const p3AfterCommit = runPipe('p3-repo.mjs', ['--dir', unborn]);
const bornFacts = p3AfterCommit.items.find((x) => x.kind === 'git_repo');
assert.ok(!('unborn_head' in bornFacts) || bornFacts.unborn_head === undefined, 'committed repo is no longer unborn');
assert.match(bornFacts.head, /^[0-9a-f]{40}$/);

const unbornPolicyFile = write(
  path.join(root, 'p3-unborn-policy.json'),
  JSON.stringify({ allow_dirs: [root], pipes: ['p0', 'p1', 'p3'], max_privilege: 'P1' }),
);
const unbornP0Input = write(
  path.join(root, 'p3-unborn-p0.json'),
  JSON.stringify({ task: 'unborn scan', round: 1, compacted: false, epoch: 1, assertions: [], new_evidence: [] }),
);
const unbornCompanion = path.join(root, 'p3-unborn-vault');
runCli(['init', '--business', unborn, '--companion', unbornCompanion]);
const unbornCliScan = runCli([
  'scan', '--business', unborn, '--companion', unbornCompanion, '--policy', unbornPolicyFile,
  '--run-pipes', '--p0-input', unbornP0Input,
]);
assert.equal(unbornCliScan.pipes.p3.status, 'ok', 'scan --run-pipes must accept an unborn business repo');
assert.ok(!unbornCliScan.capability.missing_pipes.includes('p3'), 'p3 must not appear in missing_pipes when unborn');
assert.equal(unbornCliScan.pipes.p0.status, 'idle', 'empty p0 input stays idle, not failed');
assert.ok(unbornCliScan.evidence.some((e) => e.pipe === 'p3' && e.kind === 'git_repo'));

// ---------------------------------------------------------------------------
// 2. p2-external.mjs: archive intake, forced ring2_external tags, allow-listed probes, black-lamp absence.
// ---------------------------------------------------------------------------
const p2Offline = runPipe('p2-external.mjs', []);
assertEnvelope(p2Offline, 'p2');
assert.equal(p2Offline.status, 'degraded', 'no archive and no live check must not pass green');
assert.equal(p2Offline.degraded, true);
assert.equal(p2Offline.trust, 'ring2_external');
const absence = p2Offline.items.find((x) => x.kind === 'absence');
assert.equal(absence.absence, 'external_unchecked');
for (const item of p2Offline.items) {
  assert.equal(item.trust, 'ring2_external', 'every p2 item is tagged ring2_external');
  assert.ok(!Number.isNaN(Date.parse(item.expires_at)), 'every p2 item carries expires_at');
}

const p2ArchiveFile = write(
  path.join(root, 'p2-archive.json'),
  JSON.stringify({
    items: [
      { title: 'open spec v2', url: 'https://spec.example.org/v2', verified: true, summary: 'published revision' },
      { title: ' hallway rumor', source: 'group chat', summary: 'maybe next quarter' },
      { title: 'dead mirror', url: 'https://gone.example.org', verification: 'unavailable' },
    ],
  }),
);
const p2Archived = runPipe('p2-external.mjs', ['--archive', p2ArchiveFile]);
assertEnvelope(p2Archived, 'p2');
assert.equal(p2Archived.status, 'degraded', 'an unavailable entry keeps the pipe honest');
const docs = p2Archived.items.filter((x) => x.kind === 'external_doc');
assert.equal(docs.length, 3);
assert.deepEqual(docs.map((d) => d.verification), ['verified_source', 'unverified_rumor', 'unavailable']);
assert.ok(docs.every((d) => d.trust === 'ring2_external'), 'archive items never launder into ring1');
assert.ok(docs.every((d) => !('title' in d) || typeof d.title === 'string'));
assert.ok(!docs.some((d) => d.title === undefined), 'titles survive intake');
assert.ok(!fs.readFileSync(p2ArchiveFile, 'utf8').includes('verified_source'), 'p2 never rewrites the source archive');

const p2Policy = write(
  path.join(root, 'p2-policy.json'),
  JSON.stringify({ allow_dirs: [root], allow_endpoints: ['https://allowed.example.org/api/v1?x=1'] }),
);
const p2DeniedProbe = runPipe('p2-external.mjs',
  ['--probe-url', 'https://blocked.example.net/feed', '--policy', p2Policy]);
assert.equal(p2DeniedProbe.status, 'degraded');
const blocked = p2DeniedProbe.items.find((x) => x.kind === 'external_probe');
assert.equal(blocked.denied, 'endpoint-not-allowed', 'endpoints outside the policy allow-list are refused');
assert.equal(blocked.http_status, undefined, 'a refused endpoint is never actually probed');

const p2BadProbe = runPipe('p2-external.mjs', ['--probe-url', 'http://user:pw@evil.example/x', '--policy', p2Policy]);
const bad = p2BadProbe.items.find((x) => x.kind === 'external_probe');
assert.equal(bad.denied, 'invalid-endpoint');

const p2BrokenArchive = write(path.join(root, 'p2-broken.json'), '{not json');
const p2Broken = runPipe('p2-external.mjs', ['--archive', p2BrokenArchive]);
assert.equal(p2Broken.status, 'degraded');
assert.equal(p2Broken.items.find((x) => x.denied === 'archive-unreadable') !== undefined, true);

const p2SensitiveArchive = write(path.join(root, 'p2-cache-token.json'), '[]');
const p2Sensitive = runPipe('p2-external.mjs', ['--archive', p2SensitiveArchive]);
assert.equal(p2Sensitive.items.find((x) => x.denied === 'sensitive-target') !== undefined, true);

// ---------------------------------------------------------------------------
// 3. p4-peers.mjs: shared-directory intake, member tri-state truth, zero private overreach.
// ---------------------------------------------------------------------------
const p4Idle = runPipe('p4-peers.mjs', []);
assertEnvelope(p4Idle, 'p4');
assert.equal(p4Idle.status, 'idle', 'no shared directory is idle, never an error');
assert.equal(p4Idle.degraded, false);
assert.deepEqual(p4Idle.items, []);

const p4Empty = path.join(root, 'p4-empty');
fs.mkdirSync(p4Empty, { recursive: true });
const p4EmptyRun = runPipe('p4-peers.mjs', ['--shared-dir', p4Empty]);
assert.equal(p4EmptyRun.status, 'idle');
assert.equal(p4EmptyRun.degraded, false);

const p4shared = path.join(root, 'p4-shared');
fs.mkdirSync(p4shared, { recursive: true });
write(
  path.join(p4shared, 'handoff.json'),
  JSON.stringify([
    { card_id: 'c1', from: 'agent-a', to: 'agent-b', subject: 'hand the rail over', state: 'open',
      trust: 'ring1_workspace', verified: true },
    { card_id: 'c2', from: 'agent-b', to: 'self-agent', subject: 'unverified tip',
      url: 'https://rumor.example.org' },
    { card_id: 'c3', from: 'self-agent', to: 'agent-a', subject: 'escape attempt', payload_path: '../outside.md' },
  ]),
);
write(path.join(p4shared, 'frozen.json'), JSON.stringify([
  { id: 'freeze-contract-v1', path: 'contracts.mjs' },
  { id: 'freeze-envelope-v1', path: 'assembly.mjs' },
]));
write(path.join(p4shared, '.env'), 'SHARED_SECRET=nope\n');
const p4Run = runPipe('p4-peers.mjs', ['--shared-dir', p4shared, '--self-agent', 'self-agent']);
assertEnvelope(p4Run, 'p4');
assert.equal(p4Run.status, 'degraded', 'a sensitive file in the shared pack must degrade, not be read');
const sensitiveRead = p4Run.items.find((x) => x.denied === 'sensitive-target');
assert.ok(sensitiveRead, 'sensitive filenames are refused before any read');
assert.ok(!JSON.stringify(p4Run).includes('nope'), 'denied sensitive content never leaks into the envelope');
const cards = p4Run.items.filter((x) => x.kind === 'handoff_card');
assert.equal(cards.length, 3);
assert.equal(cards.find((c) => c.card_id === 'c2').trust, 'ring2_external', 'unattributed cards fall to weakest ring');
assert.equal(cards.find((c) => c.card_id === 'c2').is_self, true, 'cards addressed to self are flagged');
assert.equal(cards.find((c) => c.card_id === 'c3').payload_denied, 'sensitive-or-escaping-path');
assert.equal(p4Run.trust, 'ring2_external', 'unverified external content forces a trust_meet downgrade');
const ledger = p4Run.items.find((x) => x.kind === 'frozen_ledger');
assert.deepEqual(ledger.frozen_entries, ['freeze-contract-v1', 'freeze-envelope-v1']);

const p4Roster = write(
  path.join(root, 'p4-roster.json'),
  JSON.stringify([
    { agent_id: 'self-agent', state: 'running' },
    { agent_id: 'agent-a', reachable: false, error: 'connection refused' },
    { agent_id: 'agent-b', quota_exhausted: true },
    { agent_id: 'agent-c', active: false },
  ]),
);
const p4CleanShared = path.join(root, 'p4-clean-shared');
fs.mkdirSync(p4CleanShared, { recursive: true });
const p4RosterRun = runPipe('p4-peers.mjs',
  ['--shared-dir', p4CleanShared, '--roster', p4Roster, '--self-agent', 'self-agent']);
assertEnvelope(p4RosterRun, 'p4');
assert.equal(p4RosterRun.status, 'ok', 'quota_exhausted is a normal state and must not degrade the pipe');
assert.equal(p4RosterRun.degraded, false);
const members = p4RosterRun.items.filter((x) => x.kind === 'member_status');
assert.deepEqual(members.map((m) => m.state), ['running', 'network_error', 'quota_exhausted', 'idle']);
assert.equal(members[0].is_self, true);
assert.equal(members[1].state === members[2].state, false, 'network_error and quota_exhausted are never conflated');

runFail(pipeFile('p4-peers.mjs'), ['--shared-dir', path.join(root, 'id_rsa')], /sensitive-target/);

// ---------------------------------------------------------------------------
// 4. p5-human.mjs: signed policy anchors, control epoch/revocation ledger, pins, whitelist collectors.
// ---------------------------------------------------------------------------
const p5Whiteboard = runPipe('p5-human.mjs', []);
assertEnvelope(p5Whiteboard, 'p5');
assert.equal(p5Whiteboard.status, 'idle', 'without a policy p5 stays a conservative whiteboard');
assert.equal(p5Whiteboard.degraded, false);
assert.deepEqual(p5Whiteboard.items, []);

const p5Business = path.join(root, 'p5-business');
write(path.join(p5Business, 'README.md'), '# anchored project\n');
write(path.join(p5Business, 'docs', 'guide.md'), '# guide\n');
write(path.join(p5Business, 'docs', 'deploy.md'), '# deploy\n');
write(path.join(p5Business, 'docs', '.env'), 'TOP_SECRET=leak-me\n');
write(path.join(p5Business, 'notes', 'scratch.md'), '# scratch\n');
const p5PolicyBody = {
  allow_dirs: [path.resolve(p5Business)],
  pipes: ['p0', 'p5'],
  max_privilege: 'P2',
  collectors: { include: ['docs/**', 'README.md'], exclude: ['docs/deploy.md'] },
};
const p5PolicyFile = write(path.join(root, 'aperture.policy.json'), JSON.stringify(p5PolicyBody));
const p5Vault = path.join(root, 'p5-vault');
runCli(['init', '--business', p5Business, '--companion', p5Vault]);
const p5Plan = runCli(['plan', '--policy', p5PolicyFile, '--companion', p5Vault]);
runCli(['approve', '--companion', p5Vault, '--plan-hash', p5Plan.plan_hash, '--save']);
const p5Pins = write(
  path.join(root, 'p5-pins.json'),
  JSON.stringify([
    { id: 'north-star', text: 'never launder unverified content as verified', priority: 'high' },
    'keep the human in the loop',
  ]),
);
const p5Run = runPipe('p5-human.mjs', [
  '--policy', p5PolicyFile, '--companion', p5Vault, '--pins', p5Pins, '--business', p5Business,
]);
assertEnvelope(p5Run, 'p5');
assert.equal(p5Run.status, 'degraded', 'the collector must refuse docs/.env and say so');
assert.equal(p5Run.trust, 'ring0_local');
const anchor = p5Run.items.find((x) => x.kind === 'policy_anchor');
assert.equal(anchor.max_privilege, 'P2');
assert.deepEqual(anchor.pipes, ['p0', 'p5']);
assert.match(anchor.policy_hash, /^[0-9a-f]{64}$/);
const control = p5Run.items.find((x) => x.kind === 'control_state');
assert.equal(control.epoch, 1);
assert.equal(control.last_approval.plan_hash, p5Plan.plan_hash);
assert.equal(control.last_approval.revoked, false);
assert.deepEqual(control.revoked, []);
const pins = p5Run.items.filter((x) => x.kind === 'human_pin');
assert.equal(pins.length, 2);
assert.equal(pins[0].priority, 'high');
assert.equal(pins[0].trust, 'ring0_local', 'human pins sit in the strongest ring');
assert.equal(pins[0].text_sha256, sha256('never launder unverified content as verified'));
assert.equal(pins[1].text, 'keep the human in the loop');
const collected = p5Run.items.filter((x) => x.kind === 'collector_file');
const collectedRead = collected.filter((x) => !x.denied);
assert.deepEqual(collectedRead.map((x) => x.path).sort(), ['README.md', 'docs/guide.md']);
assert.equal(collectedRead[0].sha256, sha256(fs.readFileSync(path.join(p5Business, collectedRead[0].path), 'utf8')));
assert.equal(typeof collectedRead[0].mtime_ms, 'number');
assert.ok(!collectedRead.some((x) => x.path === 'notes/scratch.md'), 'include patterns are honored, not a full sweep');
assert.ok(!collectedRead.some((x) => x.path === 'docs/deploy.md'), 'exclude patterns win over include');
const envDenied = collected.find((x) => x.path === 'docs/.env');
assert.equal(envDenied.denied, 'sensitive-or-escaping-path');
assert.ok(!('sha256' in envDenied) && !('size' in envDenied), 'refined: refused files expose no metadata either');
assert.ok(!JSON.stringify(p5Run).includes('leak-me'), 'sensitive payload never enters the envelope');

runCli(['revoke', '--companion', p5Vault, '--target', p5Plan.plan_hash, '--reason', 'scope change']);
const p5Revoked = runPipe('p5-human.mjs', ['--policy', p5PolicyFile, '--companion', p5Vault]);
const revokedControl = p5Revoked.items.find((x) => x.kind === 'control_state');
assert.equal(revokedControl.epoch, 2);
assert.ok(revokedControl.revoked.includes(p5Plan.plan_hash), 'terminal revocations surface in p5');
assert.equal(revokedControl.last_approval.revoked, true);

// ---------------------------------------------------------------------------
// 5. End-to-end: all six pipes through m1-5-companion.mjs scan --run-pipes, then cut 1-5 pipes at a time.
// ---------------------------------------------------------------------------
const e2eBiz = path.join(root, 'e2e-business');
fs.mkdirSync(path.join(e2eBiz, 'docs'), { recursive: true });
git(['init', '--quiet'], e2eBiz);
write(path.join(e2eBiz, 'README.md'), '# e2e project\n');
write(path.join(e2eBiz, 'docs', 'notes.md'), '# notes\n');
git(['add', 'README.md', 'docs'], e2eBiz);
commitTester(e2eBiz, 'e2e seed');

const e2ePolicy = write(
  path.join(root, 'e2e-policy.json'),
  JSON.stringify({ allow_dirs: [root], pipes: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'], max_privilege: 'P2' }),
);
const e2eP0 = write(
  path.join(root, 'e2e-p0.json'),
  JSON.stringify({
    task: 'e2e rails', round: 3, compacted: true, history_depth: 15, epoch: 2,
    assertions: [{ id: 'anchor', status: 'asserted', anchor: true, trust: 'ring1_workspace',
      epoch: 2, content: 'ship m3b', expires_at: new Date(Date.now() + 600000).toISOString() }],
    new_evidence: [],
  }),
);
const e2eP1File = write(path.join(root, 'e2e-telemetry.log'), 'tick\ntock\n');
const e2eP2Archive = write(path.join(root, 'e2e-archive.json'), JSON.stringify([
  { title: 'release note', url: 'https://notes.example.org/rel', verified: true },
]));
const e2eShared = path.join(root, 'e2e-shared');
fs.mkdirSync(e2eShared, { recursive: true });
write(path.join(e2eShared, 'frozen.json'), JSON.stringify([{ id: 'freeze-1', path: 'contracts.mjs' }]));
write(path.join(e2eShared, 'member_status.json'), JSON.stringify([
  { agent_id: 'solo-agent', state: 'running' },
]));
const e2ePins = write(path.join(root, 'e2e-pins.json'), JSON.stringify([{ id: 'focus', text: 'finish the rails' }]));
const e2eCompanion = path.join(root, 'e2e-vault');
runCli(['init', '--business', e2eBiz, '--companion', e2eCompanion]);

const e2eBaseArgs = [
  'scan', '--business', e2eBiz, '--companion', e2eCompanion, '--policy', e2ePolicy, '--run-pipes',
  '--p0-input', e2eP0, '--p1-file', e2eP1File, '--p2-archive', e2eP2Archive,
  '--p4-shared-dir', e2eShared, '--p4-roster', path.join(e2eShared, 'member_status.json'), '--p5-pins', e2ePins,
];
const e2eFull = runCli(e2eBaseArgs);
assert.deepEqual(Object.keys(e2eFull.pipes).sort(), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
for (const pipe of ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']) {
  assert.equal(e2eFull.pipes[pipe].status, 'ok', `${pipe} must run green in the full six-pipe scan`);
  assert.ok(e2eFull.evidence.some((e) => e.pipe === pipe), `evidence summary for ${pipe}`);
}
assert.equal(e2eFull.capability.capability, 'full');
assert.deepEqual(e2eFull.capability.missing_pipes, []);
assert.equal(git(['status', '--porcelain'], e2eBiz).trim(), '', 'six-pipe scan keeps the business repo untouched');

const ALL6 = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];
const cutCombos = [
  ['p2'], ['p4'], ['p5'], ['p0', 'p3'], ['p1', 'p2', 'p4'], ['p0', 'p1', 'p2', 'p3', 'p4'],
];
for (const combo of cutCombos) {
  const args = [...e2eBaseArgs];
  for (const doomed of combo) args.push('--disable-pipe', doomed);
  const cut = runCli(args);
  assert.equal(cut.capability.capability, 'degraded', `cutting ${combo.join('+')} must degrade explicitly`);
  assert.deepEqual(cut.capability.missing_pipes.slice().sort(), combo.slice().sort());
  for (const doomed of combo) assert.equal(cut.pipes[doomed].status, 'disabled');
  for (const live of ALL6.filter((p) => !combo.includes(p))) {
    assert.ok(['ok', 'idle'].includes(cut.pipes[live].status), `${live} still runs when ${combo.join('+')} are cut`);
  }
  assert.ok(cut.evidence.every((e) => !combo.includes(e.pipe)));
}

const narrowPolicy = write(
  path.join(root, 'e2e-narrow-policy.json'),
  JSON.stringify({ allow_dirs: [root], pipes: ['p0', 'p3', 'p5'] }),
);
const narrow = runCli([
  'scan', '--business', e2eBiz, '--companion', e2eCompanion, '--policy', narrowPolicy, '--run-pipes',
  '--p0-input', e2eP0, '--p2-archive', e2eP2Archive, '--p4-shared-dir', e2eShared, '--p5-pins', e2ePins,
]);
assert.equal(narrow.pipes.p1.status, 'disabled', 'policy.pipes is a hard allow-list');
assert.equal(narrow.pipes.p2.status, 'disabled');
assert.equal(narrow.pipes.p4.status, 'disabled');
assert.ok(narrow.capability.missing_pipes.includes('p1'), 'a core pipe cut by policy still counts as missing');
assert.ok(!narrow.capability.missing_pipes.includes('p2'), 'extension pipes absent from policy are not phantom misses');
assert.equal(narrow.pipes.p5.status, 'ok');
assert.equal(narrow.pipes.p0.status, 'ok');
assert.equal(narrow.pipes.p3.status, 'ok');

const noP0 = runCli(['scan', '--business', e2eBiz, '--companion', e2eCompanion, '--policy', e2ePolicy, '--run-pipes']);
assert.equal(noP0.pipes.p0.status, 'failed', 'p0 without input fails closed');
assert.equal(noP0.pipes.p4.status, 'idle', 'p4 with no shared directory is idle, not missing');
assert.ok(noP0.capability.missing_pipes.includes('p0'));
assert.ok(noP0.capability.missing_pipes.includes('p2'), 'p2 with neither archive nor live check must not pass green');
assert.equal(noP0.capability.capability, 'degraded');

console.log(JSON.stringify({ ok: true, m3b_pipes: true, root, evidence_total: e2eFull.evidence.length }, null, 2));
