import assert from 'node:assert/strict';
import { check, createGate, frameGateState, pathRoundTrip, revoke, sourceCheck, trustMeet } from './gate.mjs';

assert.equal(trustMeet('ring0_local', 'ring2_external'), 'ring2_external');
let gate = createGate({ epoch: 2, cooldown: 3 });
assert.equal(frameGateState({ revocation_epoch: 1 }, gate).accepted, false);
gate = revoke(gate); assert.equal(gate.revocation_epoch, 3); assert.equal(revoke(gate).revocation_epoch, 3);
for (const flags of [{ frozen: true }, { stale: true }, { expired: true }]) assert.equal(frameGateState({ revocation_epoch: 3 }, gate, flags).accepted, false);
assert.equal(check(gate, { now: 1, absences: ['external_retrieval_missing'] }).triggered, false);
const nudged = check(gate, { action: true, now: 4, absences: ['external_retrieval_missing', 'counterexample_missing'] });
assert.equal(nudged.nudged, true); assert.equal(nudged.reason, 'absence_detected');
assert.equal(check(gate, { toolCalls: 1, now: 5, absences: ['source_reread_missing'] }).reason, 'cooldown');
assert.equal(check(gate, { toolCalls: 1, now: 10, absences: Array(5).fill('counterexample_missing') }).reason, 'throughput_guard');
assert.throws(() => sourceCheck('javascript:bad'), /invalid source/);
assert.equal(pathRoundTrip('phase4.test.mjs').round_trip, true);
assert.equal(pathRoundTrip('../outside').valid, false);
console.log(JSON.stringify({ ok: true, epoch: gate.revocation_epoch, trust_meet: 'ring2_external', idle_suppressed: true, cooldown: true, throughput_guard: true, round_trip: true }));
