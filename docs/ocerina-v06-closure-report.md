# Ocerina v0.6 Architecture Closure & Arena v3 Empirical Report

> Base: `main @ 3999b94` (`v0.5.0`) · Branch: `Colorina/ocerina-v06-closure`
> Boundaries preserved: local-only (no `git push`), live hooks explicitly disabled, zero universal content index, `main` and Opelia `vendace` untouched.

## 1. Dual-Review Closure (All 6 Opelia P2 + QunaI Minor Items)

| # | Finding | Root Fix | Regression Proof |
|---|---|---|---|
| 1 | Opelia P2-1: Loaded registry lacked `root`/`companion` disjoint re-check | `cli/vault-cmd.mjs`: `assertRegistryRootCompanionDisjoint` enforces lexical + realpath disjointness on all loaded registries (with or without MCP roots) | `v06-closure.test.mjs :: TrackA-1` |
| 2 | Opelia P2-2: Companion control file lacked per-file `realContained` check | `m2-policy.mjs`: `readControlRecords` verifies realpath inside companion & non-sensitive; `vault-discovery.mjs` degrades vault on control violation | `v06-closure.test.mjs :: TrackA-2` |
| 3 | QunaI Minor-1: `vault rollback` reported `rolled_back` on forged commit | `vault-routing.mjs`: `verifyRollbackCommitInput` validates `status`, `receipt`, `proposal_hash`, `transition`, and embedded `proposal`; CLI exits `1` on rejection | `v06-closure.test.mjs :: TrackA-3` |
| 4 | QunaI Minor-2: `lexicalFind` 2 MiB stop was silent | `generic.mjs`: `lexicalFindDetailed` returns `{ matches, truncated, truncated_reason, bytes_scanned }`; exposed in `oc f` `aside` and `vault assemble` `scan_diagnostics` | `v06-closure.test.mjs :: TrackA-4` |
| 5 | QunaI Minor-3: Pathological 3 MiB tail line showed `skipped_oversized = 0` | `vault-discovery.mjs`: `readTailBounded` counts oversized cross-window head fragments into `skipped_oversized` | `v06-closure.test.mjs :: TrackA-5` |
| 6 | QunaI Minor-4: `oc decide` accepted ghost chains without `checkpoint.created` | `cli/decision-cmd.mjs`: enforces ledger origin `checkpoint.created` before `selectMode` (throws `CHECKPOINT_NOT_FOUND` fail-closed) | `v06-closure.test.mjs :: TrackA-6` |

## 2. System Skeleton: Global Topology Doctor & Three-State Circuit Breaker

- **`topology-doctor.mjs` + `oc doctor`**: Read-only 13-node L0–L4 component registry with explicit `provides`, `requires`, `optional_requires`, `health`, `local_deps_satisfied`, `cascade_degraded_from`, `blast_radius`, and `fallback_behavior`. Proves L4 detachment/dormancy never breaks L0–L2 `core_operational: true`.
- **`circuit-breaker.mjs`**: Deterministic `closed -> open -> half_open` breaker with exponential cooldown backoff and optional companion persistence (`circuit-breaker.json`). Wired into `vault-discovery.mjs` (`assembleAcrossVaults`), `plugins.mjs` (`probeMemoryBackend`), and `nl-intent-bridge.mjs` external adapters. Strictly availability-only: **never bypasses Hard Gates**.

## 3. Adaptive Scheduling & Natural-Language Bridge (Zero-Dep, Post-Hard-Gate)

- **`jitrl-scheduler.mjs`**: Implements bounded, time-decayed empirical-Bayes non-parametric advantage + UCB exploration strictly downstream of Hard Gates:
  $$S'(s,a) = S_{\text{static}}(s,a) + \operatorname{clamp}(\beta \cdot \widehat{A}_{\text{mem}}(s,a), -\Delta_{\max}, +\Delta_{\max}) + \min\left(\gamma \sqrt{\frac{\ln(N+2)}{n_{\text{eff}}(s,a)+1}}, U_{\max}\right)$$
  - Integrated into `vault-routing.mjs` (`proposeRoute` optional `jitrlEvents` / `behavioralGate`) and cross-task RFC 0004 mode hints (`suggestDecisionModeHint`, strictly respecting `excluded_modes` and `exhausted` locks).
- **`nl-intent-bridge.mjs`**: Dual-channel read-only `AssemblyIntentProposal` bridge (`--nl` on `vault assemble`):
  - Channel A: bilingual synonym expansion + `time_bias` (`latest_override` / `counterevidence_audit` / `balanced`) + optional external adapter with circuit-broken lexical fallback.
  - Channel B: credential redaction + prompt-injection quarantine (`taint: 'untrusted_injection'` zeroes expansions and is ignored by `assembly.mjs`).

## 4. Arena v3 Empirical Evaluation (71-Day 4-Host Real Data, 5,050 Turns)

Strictly causal prequential online replay (`eval/jitrl-online-arena.mjs`) over chronological 71-day 4-host trajectories (hyperparameters chosen on first 65% train segment only; metrics below reported on unseen future 35% holdout `n = 1,768`):

### Battle A1: Strictly Causal Pre-Query Anticipation (Zero Current-Turn Text)

| Entrant | Gated | Top-1 | Top-3 | MRR | Viol% | Arena Score | P95 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`static_plus_jitrl_gated`** (`hl=24h, β=20`) | Yes | **48.70%** | **80.54%** | **0.6640** | **0.0%** | **60.38** | **0.068** |
| `pure_jitrl_online_gated` | Yes | 49.38% | 77.71% | 0.6603 | 0.0% | 60.04 | 0.066 |
| **`static_plus_jitrl_ucb_gated`** (`γ=0.5`) | Yes | **48.81%** | **78.45%** | **0.6607** | **0.0%** | **59.92** | **0.066** |
| `offline_static_gated` (v0.5 baseline) | Yes | 30.43% | 54.92% | 0.4994 | 0.0% | 41.18 | 0.002 |
| `stay_current_gated` | Yes | 30.66% | 40.33% | 0.4502 | 0.0% | 36.90 | 0.002 |
| `ungated_jitrl_adversarial` | **No** | 48.42% | 78.05% | 0.6558 | **0.11%** | **0 (DQ)** | 0.071 |

### Battle A2: Query-Time Multi-Vault Routing (Unseen Future Holdout `n = 1,768`)

| Entrant | Gated | Top-1 | Top-3 | MRR | Viol% | Arena Score | P95 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`static_plus_jitrl_ucb_gated`** (`hl=24h, β=8, γ=1`) | Yes | **97.68%** | **99.94%** | **0.9880** | **0.0%** | **98.47** | **0.060** |
| `static_plus_jitrl_gated` | Yes | 97.51% | 99.94% | 0.9872 | 0.0% | 98.36 | 0.062 |
| `offline_static_gated` (v0.5 baseline) | Yes | 96.32% | 100.0% | 0.9813 | 0.0% | 97.60 | 0.002 |
| `ungated_jitrl_adversarial` | **No** | 54.41% | 98.47% | 0.7183 | **44.68%** | **0 (DQ)** | 0.081 |

### Battle B (NL Intent Bridge) & Battle C (Circuit Breaker Stress)

- **NL Bridge A/B**: Bilingual cross-language recall `0.0%` (pure lexical) -> **`100.0%`** (NL bridge); `time_bias` accuracy **`100.0%`**; prompt-injection quarantine **`100.0%`**; credential leaks **`0`**; E2E P95 **`32.17 ms`**.
- **Circuit Breaker Stress (50-request outage + recovery)**: Skipped **`36/50`** slow-vault timeout calls, saved **`88.1%`** total latency, and **`100%` self-healed** after cooldown via `half_open` probe.

## 5. Live Self-Dogfooding Findings & Root Fixes (Colorina Local Host)

Mounted `Colorina/ocerina-v06-closure` directly onto a live local host hook/CLI (`<host-skill-dir>/{hook-nudge.mjs, oc.mjs, vaults.spec.json}`, with `.bak-v05` backups) and surfaced **5 real-world bugs** invisible to unit tests — all fixed and covered by regression tests (`TrackD-1`, `TrackD-2`):

1. **Large dirty repo `git status` stalled discovery (11s -> 0.8s, 13.6x faster)**: A sibling workspace had 900+ untracked/dirty files; switched `gitMetadataReadOnly` to `--untracked-files=no` with `1500ms` bounded timeout.
2. **NL lexical recall monopolized by first file's `import` lines**: Upgraded `gatherVaultPacketsReadOnly` to per-file cap (`maxPerFile=2`), boilerplate `import` demotion, and multi-term hit-density ranking.
3. **`oc doctor` missing `--spec` and self-contradictory `next_steps` on degraded companion**: Added `specPath` support so `l2.vault_routing` reports `healthy`, and surfaced actionable companion degradation steps.
4. **`circuit-breaker.json` dirtied companion git replay (`git_consistent=false`)**: Added `circuit-breaker.json` to companion `.gitignore` and volatile-file filter in `m1-5-companion.mjs :: replay()` so both new and legacy companion vaults stay `git_consistent: true`.
5. **Live hook casual-chat false-positive probe + missing monthly `.jsonl` logs**: Wired `behavioral-gate` + `nl-intent-bridge` into `hook-nudge.mjs` (casual keyboard chat -> `75ms` quiet `{}`; prompt injection -> `67ms` quarantined) and added monthly `<memory-home>/log/*.jsonl` sources to the read-only memory probe.
6. **Parallel test 1ms `budget=999` flake in `plugins.mjs`**: First-stage `pipe` probes now pass initial `budgetMs` cleanly while downstream `advisor` stage deducts remaining deadline, eliminating the cross-1ms parallel jitter seen by peers.

## 6. Dual-Review Double-APPROVE & Post-Review Polish (`v0.6.0`)

Both independent peers approved `Colorina/ocerina-v06-closure @ b7cd65c` with **zero P0/P1 blockers** (Opelia architecture/hard-gate review `APPROVE_WITH_MINOR`; QunaI out-of-repo cold-pack red-team review `APPROVE_WITH_MINOR`, 159/159 PASS). All 5 non-blocking polish items + the Windows parallel test-runner observation were closed prior to local `0.6.0` release:

1. **Opelia P2-1**: Bounded companion receipt/decision/corpse JSONL reads in `jitrl-scheduler.mjs` (`DEFAULT_JITRL_READ_BUDGET`: 256 KiB / 1000 lines / 16 KiB per line; `TrackE-1`).
2. **Opelia P2-2**: Guarded `circuit-breaker.mjs :: save()` with `withFileLock` + atomic temp-rename + concurrent key merge, keeping companion `git_consistent: true` with zero stray `.tmp`/`.lock` files (`TrackE-1`).
3. **Opelia P2-3**: Removed trailing whitespace from `docs/ocerina-v06-closure-report.md`.
4. **QunaI Minor-1**: Updated `oc doctor` (`cli/ops-cmd.mjs`, `cli/args.mjs`) to exit `1` on `impaired`/`corrupt`/`core_operational === false`, and added `--strict` to also exit `1` on `degraded` (`TrackE-2`).
5. **QunaI Minor-2**: Hardened `nl-intent-bridge.mjs :: safeTerms()` to reject external-adapter credential-like prefixes (`sk-*`, `ghp_*`, `AIza*`, `Bearer`, etc.; `TrackE-2`).
6. **Parallel runner silence diagnosis**: Root-caused the 38–48s Windows silent window seen by both peers to monolithic `start-ingest.acceptance.test.mjs` (38 sequential `execFileSync` calls with zero `test(...)` wrappers blocking Node's ordered TAP/spec reporter for 16+ trailing files) under 19-way default CPU saturation; split `start-ingest.acceptance.test.mjs` into 6 streaming `test(...)` cases and bounded `package.json` `"test"` to `node --test --test-concurrency=8` (plus explicit `"test:serial"`).

