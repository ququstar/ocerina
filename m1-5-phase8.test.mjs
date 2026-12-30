import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-cli-'));
const business = path.join(root, 'business');
const companion = path.join(root, 'vault');
fs.mkdirSync(business);
execFileSync('git', ['init', '--quiet'], { windowsHide: true, cwd: business });

const cli = path.resolve('m1-5-companion.mjs');
const run = (args, env) =>
  JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, encoding: 'utf8', env: { ...process.env, ...env } }));
const runFail = (args, pattern) => {
  try {
    execFileSync(process.execPath, [cli, ...args], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    assert.equal(e.status, 1, 'CLI should exit with status 1');
    assert.match(String(e.stderr), pattern);
    return;
  }
  assert.fail('CLI should have failed');
};

assert.throws(() => run(['init', '--business', business, '--companion', business]));
assert.throws(() => run(['init', '--business', business, '--companion', root]));
assert.throws(() => run(['init', '--business', root, '--companion', business]));

run(['init', '--business', business, '--companion', companion]);

// Regression: companion.json and state.json must be valid JSON (no literal "\\n" tail).
const parseable = (file) => {
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('\\n'), `${path.basename(file)} must not contain a literal backslash-n`);
  return JSON.parse(raw);
};
assert.equal(parseable(path.join(companion, 'companion.json')).schema_version, 'm1.5-companion-v0');
assert.equal(parseable(path.join(companion, 'state.json')).snapshot_hash.length, 64);

const input = path.join(root, 'frame.json');
fs.writeFileSync(input, JSON.stringify({ content: { x: 1 }, scope: 'public', epoch: 1 }));
const s = run(['sync', '--business', business, '--companion', companion, '--input', input, '--disable-pipe', 'p0']);
assert.equal(s.capability.capability, 'degraded');
assert.deepEqual(s.capability.missing_pipes, ['p0']);

for (const p of ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']) {
  const x = run([
    'sync', '--business', business, '--companion', companion, '--input', input, '--disable-pipe', p,
  ]);
  assert.equal(x.capability.capability, 'degraded');
  assert.deepEqual(x.capability.missing_pipes, [p]);
}
parseable(path.join(companion, 'state.json'));

const before = fs.readdirSync(business).sort();
const state = path.join(companion, 'state.json');
const log = path.join(companion, 'companion.log.jsonl');
const frames = path.join(companion, 'frames.jsonl');
const mt = [fs.statSync(state).mtimeMs, fs.statSync(log).mtimeMs, fs.statSync(frames).mtimeMs];
const status = execFileSync('git', ['status', '--porcelain'], { windowsHide: true, cwd: companion, encoding: 'utf8' });
const v = run(['view', '--companion', companion]);
const r = run(['replay', '--companion', companion]);
assert.deepEqual(r.snapshot_hash, v.snapshot_hash);
assert.deepEqual(
  [fs.statSync(state).mtimeMs, fs.statSync(log).mtimeMs, fs.statSync(frames).mtimeMs],
  mt,
);
assert.equal(execFileSync('git', ['status', '--porcelain'], { windowsHide: true, cwd: companion, encoding: 'utf8' }), status);

const opened = run(['open', '--companion', companion, '--frame', s.frame_hash]);
assert.equal(opened.content_hash, s.content_hash);
assert.deepEqual(fs.readdirSync(business).sort(), before);
const shown = execFileSync('git', ['show', 'HEAD:frames.jsonl'], { windowsHide: true, cwd: companion, encoding: 'utf8' });
assert.ok(shown.includes(s.frame_hash));

const noGit = run(['sync', '--business', business, '--companion', companion, '--input', input], { PATH: '' });
assert.equal(noGit.capability.git, 'unavailable');

// Regression: CLI sync goes through IsolationStore, one shard file per instance,
// with a deterministic reducer snapshot and strict scope enforcement.
const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-iso-'));
const isoBusiness = path.join(isoRoot, 'business');
const isoCompanion = path.join(isoRoot, 'vault');
fs.mkdirSync(isoBusiness);
execFileSync('git', ['init', '--quiet'], { windowsHide: true, cwd: isoBusiness });
const isoBefore = fs.readdirSync(isoBusiness).sort();
const isoSync = (identity, contentFile) =>
  run([
    'sync', '--business', isoBusiness, '--companion', isoCompanion, '--input', contentFile,
    '--agent', identity.agent, '--instance', identity.instance,
    '--task', 'iso-task', '--session', 'iso-session', '--scope', identity.scope,
  ]);
const contentA = path.join(isoRoot, 'a.json');
fs.writeFileSync(contentA, JSON.stringify({ content: { shared: 1 }, scope: 'public', epoch: 1 }));
const contentB = path.join(isoRoot, 'b.json');
fs.writeFileSync(contentB, JSON.stringify({ content: { fresh: 2 }, scope: 'public', epoch: 2 }));

const a1 = isoSync({ agent: 'agent-1', instance: 'inst-1', scope: 'public' }, contentA);
const a2 = isoSync({ agent: 'agent-2', instance: 'inst-2', scope: 'public' }, contentA);
assert.ok(fs.existsSync(path.join(isoCompanion, 'isolation', 'inst-1.shard.jsonl')));
assert.ok(fs.existsSync(path.join(isoCompanion, 'isolation', 'inst-2.shard.jsonl')));
assert.equal(a1.isolation.snapshot_hash.length, 64);
assert.equal(a2.isolation.snapshot_hash, a1.isolation.snapshot_hash);
assert.equal(a1.frame_hash, a2.frame_hash);

const b3 = isoSync({ agent: 'agent-3', instance: 'inst-3', scope: 'public' }, contentB);
assert.notEqual(b3.isolation.snapshot_hash, a1.isolation.snapshot_hash);
assert.notEqual(b3.frame_hash, a1.frame_hash);

const isoState = path.join(isoCompanion, 'state.json');
const isoLog = path.join(isoCompanion, 'companion.log.jsonl');
const isoFrames = path.join(isoCompanion, 'frames.jsonl');
const isoMt = [fs.statSync(isoState).mtimeMs, fs.statSync(isoLog).mtimeMs, fs.statSync(isoFrames).mtimeMs];
const isoStatus = execFileSync('git', ['status', '--porcelain'], { windowsHide: true, cwd: isoCompanion, encoding: 'utf8' });
const isoView = run(['view', '--companion', isoCompanion]);
const isoReplay = run(['replay', '--companion', isoCompanion]);
assert.equal(isoReplay.snapshot_hash, isoView.snapshot_hash);
assert.deepEqual(
  [fs.statSync(isoState).mtimeMs, fs.statSync(isoLog).mtimeMs, fs.statSync(isoFrames).mtimeMs],
  isoMt,
);
assert.equal(execFileSync('git', ['status', '--porcelain'], { windowsHide: true, cwd: isoCompanion, encoding: 'utf8' }), isoStatus);
assert.deepEqual(fs.readdirSync(isoBusiness).sort(), isoBefore);

// A member-scope sync by its own agent is allowed and stays out of the public frames log.
const memberSync = isoSync({ agent: 'member-9', instance: 'inst-m', scope: 'member/member-9' }, contentB);
assert.equal(memberSync.scope, 'member/member-9');
assert.ok(fs.existsSync(path.join(isoCompanion, 'isolation', 'inst-m.shard.jsonl')));
const memberFrames = fs.readFileSync(isoFrames, 'utf8');
assert.ok(!memberFrames.includes(memberSync.frame_hash));

runFail(
  [
    'sync', '--business', isoBusiness, '--companion', isoCompanion, '--input', contentA,
    '--agent', 'agent-1', '--instance', 'inst-x', '--task', 'iso-task', '--session', 'iso-session',
    '--scope', 'member/agent-9',
  ],
  /scope boundary violation/,
);
runFail(
  [
    'sync', '--business', isoBusiness, '--companion', isoCompanion, '--input', contentA,
    '--agent', 'agent-1', '--instance', 'inst-x', '--task', 'iso-task', '--session', 'iso-session',
    '--scope', 'task/iso-task/other-session',
  ],
  /scope boundary violation/,
);
runFail(
  [
    'sync', '--business', isoBusiness, '--companion', isoCompanion, '--input', contentA,
    '--agent', 'agent-1', '--scope', 'member/../escape',
  ],
  /scope/,
);

console.log(
  JSON.stringify(
    { ok: true, cli: true, commit: s.commit, frame_hash: s.frame_hash, snapshot_hash: r.snapshot_hash },
    null,
    2,
  ),
);
