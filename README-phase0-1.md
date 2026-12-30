# Phase 0–1 contract slice

`contracts.mjs` provides dependency-free constructors for `CapabilityClaim`, `HostEnvelope`, `InstallPlan`, `Artifact`, `Evidence`, `Receipt`, and `Cleanup`. Serialization uses recursively sorted keys. Constructors retain unknown fields so a newer schema can be read and replayed by an older doctor.

`aperture-doctor.mjs` performs a read-only local profile. It checks only the current workspace, runtime metadata, and visible `node`/`git` entrypoints. It never reads credentials, connects to a network, writes to the profiled workspace, starts a process, escalates privileges, or installs anything. The emitted plan has empty components, permissions, side effects, and rollback actions and is a proposal only.

Phase 2 adds `compileLeastPrivilegePlan`, `validatePlan`, and `approvalStub`. Compilation produces a stable `plan_hash` and marks plans with missing tested capabilities as `degraded`. Validation returns `valid`, `stale` for environment drift, `expired`, or `hash_mismatch`. Approval is an evidence-only decision record, and both approval outcomes keep `side_effects_performed` empty.

Phase 3 adds `frames.mjs`. `proposalFrame` and `commitFrame` are separate states, and both JSON and natural-language projections carry the same committed `frame_hash`. Projections support `focus_only`, `focus_with_halo`, `survey`, and `audit`, with `hot`, `dim`, and `ptr` representations. Blocked packets are filtered from every projection. Agent controls return records for rejection, original-evidence requests, command ownership, and pin proposals without mutating evidence or executing commands. When structured frames are unavailable, projections explicitly mark `degraded` and use a natural-language fallback. Position metadata records a static-prefix/dynamic-tail strategy as an observable hypothesis only, with no KV-cache integration.

Phase 4 adds the replayable `gate.mjs` contract. Revocation epochs are monotonic and terminal, old epochs and frozen, stale, or expired frames are blocked, and trust meet selects the least trusted ring. Checks only trigger for `toolCalls > 0` or an explicit action, with idle suppression, cooldown, source validation, and throughput protection. Absence results are factual records limited to external retrieval, frozen ledger, counterexample, and source reread gaps. The gate never forces network access or decides for the Agent.

```powershell
node contracts.test.mjs
node aperture-doctor.mjs --self-test
node phase2.test.mjs
node phase3.test.mjs
node security-extreme.test.mjs
node phase4.test.mjs
node aperture-doctor.mjs --workspace . --out doctor.json --allow-write
```

The profile uses a fixed observation window for replayable fixtures. A real host fingerprint still changes when platform, architecture, runtime, or workspace changes. This slice does not execute probes supplied by a host, validate an approval, apply a plan, or claim support for MCP and hook behavior.
