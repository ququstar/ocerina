import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IsolationStore } from './m1-isolation.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-dual-'));
const first = new IsolationStore({
  directory,
  instance_id: 'inst-a',
  agent_id: 'agent-a',
  task_id: 'task-a',
  session_id: 'session-a',
});
const second = new IsolationStore({
  directory,
  instance_id: 'inst-b',
  agent_id: 'agent-b',
  task_id: 'task-b',
  session_id: 'session-b',
});
const firstFrame = first.appendShard({
  scope: 'public',
  epoch: 1,
  visibility: 'public',
  source: 'dual-a',
  trust: 'ring0_local',
  content: { frame: 'a' },
});
const secondFrame = second.appendShard({
  scope: 'public',
  epoch: 1,
  visibility: 'public',
  source: 'dual-b',
  trust: 'ring0_local',
  content: { frame: 'b' },
});
assert.ok(fs.existsSync(path.join(directory, 'inst-a.shard.jsonl')));
assert.ok(fs.existsSync(path.join(directory, 'inst-b.shard.jsonl')));

const reducer = new IsolationStore({
  directory,
  instance_id: 'reducer',
  agent_id: 'reducer',
  task_id: 'reduce-task',
  session_id: 'reduce-session',
});
const snapshot = reducer.reduce([firstFrame, secondFrame], { role: 'reducer' });
assert.equal(snapshot.epoch, 1);
assert.equal(snapshot.frames.length, 2);
assert.deepEqual(
  snapshot.frames.map((frame) => frame.envelope.content).sort((x, y) => x.frame.localeCompare(y.frame)),
  [{ frame: 'a' }, { frame: 'b' }],
);
assert.equal(snapshot.snapshot_hash.length, 64);

const replayA = new IsolationStore({
  directory,
  instance_id: 'inst-a',
  agent_id: 'agent-a',
  task_id: 'task-a',
  session_id: 'session-a',
});
const replayB = new IsolationStore({
  directory,
  instance_id: 'inst-b',
  agent_id: 'agent-b',
  task_id: 'task-b',
  session_id: 'session-b',
});
assert.equal(replayA.shards.length, 1);
assert.equal(replayB.shards.length, 1);
assert.equal(replayA.shards[0].envelope.content.frame, 'a');
assert.equal(replayB.shards[0].envelope.content.frame, 'b');

assert.throws(() => reducer.reduce([firstFrame], {}), /reducer capability required/);

const memberFrame = first.appendShard({
  scope: 'member/agent-a',
  epoch: 0,
  visibility: 'member',
  source: 'member-a',
  trust: 'ring0_local',
  content: { private: true },
});
assert.throws(
  () => second.sync([memberFrame], { agent_id: 'agent-b', task_id: 'task-b', session_id: 'session-b' }),
  /scope boundary violation/,
);

const taskFrame = first.appendShard({
  scope: 'task/task-a/session-a',
  epoch: 0,
  visibility: 'task',
  source: 'task-a',
  trust: 'ring0_local',
  content: { task: true },
});
assert.throws(
  () => second.sync([taskFrame], { agent_id: 'agent-b', task_id: 'task-b', session_id: 'session-b' }),
  /scope boundary violation/,
);

console.log(
  JSON.stringify({
    ok: true,
    frames: snapshot.frames.length,
    epoch: snapshot.epoch,
    replayed: [replayA.shards.length, replayB.shards.length],
    reducer_gate: true,
    scope_guards: true,
  }),
);
