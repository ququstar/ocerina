import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IsolationStore } from './m1-isolation.mjs';

const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-replay-'));
const identity = { directory: d, instance_id: 'i', agent_id: 'a', task_id: 't', session_id: 's' };
const s = new IsolationStore(identity);
s.appendShard({
  scope: 'member/a',
  epoch: 0,
  visibility: 'member',
  source: 'x',
  trust: 'ring0_local',
  content: { a: 1 },
});
s.revoke('i');
s.freeze('i');
const l = s.acquireLease('r', { now: 1, expiry: 2 });
assert.throws(() => s.acquireLease('r', { resource_hash: 'bad', now: 1, expiry: 3 }));

const n = new IsolationStore(identity);
assert.ok(n.revoked.has('i') && n.frozen.has('i'));
assert.equal(n.leases.get('r').fencing_token, l.fencing_token);

// The WAL epoch/freeze/lease records and the shard record must survive a reload.
assert.equal(n.shards.length, 1);
assert.equal(n.quarantine.length, 0);

assert.throws(() => n.sync(s.shards[0] ? [s.shards[0]] : [], { agent_id: 'b' }));
assert.equal(n.sync([], { role: 'reducer' }).length, 0);

console.log('m1 replay ok');
