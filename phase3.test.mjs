import assert from 'node:assert/strict';
import { commitFrame, projectFrame, proposalFrame, proposePin, rejectFrame, requestOriginal, runAgentCommand } from './frames.mjs';

const original = [
  { id: 'hot-1', representation: 'hot', text: 'current decision', evidence_ref: 'artifact:1' },
  { id: 'dim-1', representation: 'dim', text: 'nearby context' },
  { id: 'ptr-1', representation: 'ptr', text: 'source pointer' },
  { id: 'blocked-1', representation: 'hot', text: 'blocked candidate', blocked: true },
];
const proposal = proposalFrame({ packets: original, sourceRefs: ['artifact:1'], metadata: { fixture: 'three-representations' } });
const committed = commitFrame(proposal);
assert.equal(proposal.frame_kind, 'proposal');
assert.equal(committed.frame_kind, 'committed');
assert.equal(committed.packets.some(item => item.id === 'blocked-1'), false);
for (const mode of ['focus_only', 'focus_with_halo', 'survey', 'audit']) {
  const json = projectFrame(committed, { mode, format: 'json' });
  const natural = projectFrame(committed, { mode, format: 'natural' });
  assert.equal(json.frame_hash, committed.frame_hash);
  assert.equal(natural.includes(committed.frame_hash), true);
  assert.equal(natural.includes('blocked-1'), false);
}
assert.deepEqual(projectFrame(committed, { mode: 'focus_only' }).packets.map(item => item.id), ['hot-1']);
assert.deepEqual(projectFrame(committed, { mode: 'focus_with_halo' }).packets.map(item => item.id), ['hot-1', 'dim-1']);
assert.deepEqual(projectFrame(committed, { mode: 'survey' }).packets.map(item => item.id), ['hot-1', 'dim-1', 'ptr-1']);
const degraded = projectFrame(committed, { mode: 'audit', structured: false });
assert.equal(degraded.degraded, true);
assert.equal(degraded.fallback, 'natural-language');
assert.equal(rejectFrame(committed).original_evidence_unchanged, true);
assert.equal(requestOriginal(committed, 'artifact:1').found.id, 'hot-1');
assert.equal(runAgentCommand('git status').executed, false);
assert.equal(proposePin('ptr-1').proposal_only, true);
console.log(JSON.stringify({ ok: true, frame_hash: committed.frame_hash, modes: ['focus_only', 'focus_with_halo', 'survey', 'audit'], blocked_absent: true, agent_controls: true, degraded: true }));
