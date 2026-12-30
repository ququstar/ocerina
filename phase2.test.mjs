import assert from 'node:assert/strict';
import { approvalStub, compileLeastPrivilegePlan, profileHost, validatePlan } from './contracts.mjs';

const envelope = profileHost({ workspace: process.cwd() });
const plan = compileLeastPrivilegePlan(envelope, { requiredCapabilities: ['workspace.reachable'], now: '2030-01-01T00:00:00.000Z', expiresAt: '2030-01-02T00:00:00.000Z' });
assert.equal(plan.status, 'proposal');
assert.equal(plan.side_effects.length, 0);
assert.equal(plan.permissions.length, 0);
assert.equal(validatePlan(plan, envelope, { now: '2030-01-01T12:00:00.000Z' }).status, 'valid');
assert.equal(approvalStub(plan).decision, 'rejected');
assert.equal(approvalStub(plan, { approved: true }).side_effects_performed.length, 0);

const expired = validatePlan(plan, envelope, { now: '2030-01-03T00:00:00.000Z' });
assert.equal(expired.status, 'expired');
const drifted = { ...envelope, environment_fingerprint: 'different-environment' };
const stale = validatePlan(plan, drifted);
assert.equal(stale.status, 'stale');
const tampered = { ...plan, scope: 'outside-workspace' };
assert.equal(validatePlan(tampered, envelope).status, 'hash_mismatch');

const degraded = compileLeastPrivilegePlan(envelope, { requiredCapabilities: ['capability.never-tested'] });
assert.equal(degraded.status, 'degraded');
assert.equal(degraded.degraded_reasons[0].fallback, 'manual-review');
assert.equal(degraded.side_effects.length, 0);
console.log(JSON.stringify({ ok: true, statuses: [plan.status, expired.status, stale.status, validatePlan(tampered, envelope).status, degraded.status], no_side_effects: true }));
