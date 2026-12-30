import assert from 'node:assert/strict';
import { artifact, capabilityClaim, canonicalJson, cleanup, evidence, hostEnvelope, installPlan, receipt, sha256 } from './contracts.mjs';

const claim = capabilityClaim({ capability: 'filesystem.read', source: 'tested', confidence: 1, observed_at: '2030-01-01T00:00:00.000Z', expires_at: '2030-01-02T00:00:00.000Z', scope: 'workspace', restrictions: ['read-only'], fallback: 'degraded', evidence_ref: 'probe:fs' });
const envelope = hostEnvelope({ host_id: 'host_fixture', host_kind: 'cli', operating_system: 'fixture', architecture: 'x64', runtime: 'node fixture', workspace_scope: 'workspace', visible_entrypoints: ['node'], declared_capabilities: [{ ...claim, source: 'declared' }], observed_capabilities: [{ ...claim, source: 'observed' }], tested_capabilities: [claim], adapter: { id: 'adapter-envelope-v0', version: '0.1.0' }, environment_fingerprint: 'env_fixture', probe_policy: { mode: 'read-only' }, unknown_future_field: { preserved: true } });
assert.equal(JSON.parse(canonicalJson(envelope)).unknown_future_field.preserved, true);
const plan = installPlan({ plan_id: 'plan_fixture', environment_fingerprint: 'env_fixture', adapter: envelope.adapter, schema_version: 'adapter-envelope-v0', components: [], required_capabilities: [claim], scope: 'workspace', permissions: [], side_effects: [], preconditions: [], rollback_recipe: [], expires_at: '2030-01-02T00:00:00.000Z', status: 'proposal', unknown_future_field: 7 });
assert.equal(plan.plan_hash, sha256({ ...plan, plan_hash: undefined }));
artifact({ artifact_ref: 'artifact:x', content_hash: 'abc', source: 'fixture', lifecycle: 'immutable' });
evidence({ artifact_ref: 'artifact:x', source_span: { start: 0, end: 1 }, content_hash: 'abc', extractor: { id: 'fixture', version: '1' }, taint: 'external', trust_ring: 'ring2_external', lifecycle: 'active', qualification: 'pointer' });
receipt({ receipt_id: 'receipt:x', operation: 'install', status: 'proposed', idempotency_key: 'idem:x', before_snapshot: {}, after_receipt: {}, rollback_result: 'not-run', pending_cleanup: [] });
cleanup({ cleanup_id: 'cleanup:x', status: 'pending', items: [] });
console.log(JSON.stringify({ ok: true, schema: 'adapter-envelope-v0', unknown_fields: 'round-trip', plan_hash: plan.plan_hash }));
