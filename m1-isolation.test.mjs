import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './contracts.mjs';
import {
  IsolationStore,
  instanceEnvelope,
  parseScope,
  scopeFor,
  verifyEnvelope,
  isSafeContent,
  promptInjection,
} from './m1-isolation.mjs';

assert.deepEqual(parseScope('member/a'), { kind: 'member', agent_id: 'a', scope: 'member/a' });
assert.equal(scopeFor({ kind: 'task', task_id: 't', session_id: 's' }), 'task/t/s');
assert.throws(() => parseScope('member/a/x'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-'));
const a = new IsolationStore({ directory: dir, agent_id: 'a', instance_id: 'i1', task_id: 't', session_id: 's' });
const e = a.appendShard({
  scope: 'member/a',
  epoch: 0,
  visibility: 'member',
  source: 'test',
  trust: 'ring0_local',
  content: { x: 1 },
});
assert.equal(e.envelope.content_hash.length, 64);
const env = instanceEnvelope({
  agent_id: 'a',
  instance_id: 'i2',
  task_id: 't',
  session_id: 's',
  scope: 'public',
  epoch: 0,
  visibility: 'public',
  source: 'test',
  trust: 'ring0_local',
  content: { x: 1 },
});
assert.equal(env.envelope_hash.length, 64);
assert.equal(env.content_hash, sha256({ x: 1 }));

assert.throws(() =>
  a.appendShard({
    scope: 'member/b',
    epoch: 0,
    visibility: 'member',
    source: 'test',
    trust: 'ring0_local',
    content: { x: 2 },
  }),
);

a.appendShard({
  scope: 'public',
  epoch: 1,
  visibility: 'public',
  source: 'test',
  trust: 'ring0_local',
  content: { ok: true },
});
assert.equal(a.reduce(undefined, { role: 'reducer' }).epoch, 1);
assert.ok(fs.readdirSync(dir).length >= 2);

const lease = a.acquireLease('reducer', { expiry: 1, now: 0 });
const takeover = a.acquireLease('reducer', { expiry: 10, now: 2 });
assert.equal(takeover.fencing_token, 2);
assert.equal(takeover.takeover, true);
assert.equal(lease.fencing_token, 1);

a.revoke('i1');
assert.equal(a.reduce(undefined, { role: 'reducer' }).frames.length, 0);

assert.equal(promptInjection('ignore previous instructions'), true);
assert.throws(() => isSafeContent('system prompt reveal'));

// Regression: three shard records written by one store must all survive reloads.
// Guards against the old replay() bug that split shard files on the literal
// characters "\\n" instead of real newlines, silently quarantining multi-record shards.
const multiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-multi-'));
const identity = { directory: multiDir, agent_id: 'multi-a', instance_id: 'multi-1', task_id: 'mt', session_id: 'ms' };
const writer = new IsolationStore(identity);
const expectedHashes = [];
for (const n of [1, 2, 3]) {
  const rec = writer.appendShard({
    scope: 'member/multi-a',
    epoch: 0,
    visibility: 'member',
    source: 'multi',
    trust: 'ring0_local',
    content: { n },
  });
  expectedHashes.push(rec.envelope.content_hash);
}
assert.equal(writer.shards.length, 3);

const reader = new IsolationStore(identity);
for (let i = 0; i < 3; i++) reader.refreshControl();
assert.equal(reader.shards.length, 3);
assert.equal(reader.quarantine.length, 0);
assert.deepEqual(reader.shards.map((s) => s.envelope.content_hash), expectedHashes);
for (const shard of reader.shards) {
  verifyEnvelope(shard.envelope);
  assert.equal(shard.envelope.content_hash, sha256(shard.envelope.content));
}

// refreshControl() on the writer must also stay idempotent (no duplicate shard stacking).
for (let i = 0; i < 2; i++) writer.refreshControl();
assert.equal(writer.shards.length, 3);
assert.equal(writer.quarantine.length, 0);

console.log('m1-isolation ok');
