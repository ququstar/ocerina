# Changelog

## 0.6.0

- **Global Topology Self-Check (`topology-doctor.mjs` / `oc doctor`)**: Added a read-only
  13-node L0–L4 component dependency registry (`provides`, `requires`, `optional_requires`,
  `health`, `local_deps_satisfied`, `cascade_degraded_from`, `blast_radius`, `fallback_behavior`)
  with `--spec` / `--registry` support and script-gateable exit codes (`impaired`/`corrupt`
  exits `1` by default; `--strict` also exits `1` on `degraded`).
- **Deterministic Three-State Circuit Breaker (`circuit-breaker.mjs`)**: Implemented
  `closed -> open -> half_open` exponential backoff with locked, atomic-rename companion
  persistence (`withFileLock` + temp-rename + concurrent key merge in `circuit-breaker.json`,
  ignored by companion `.gitignore` and `replay()` volatile filter so `git_consistent` stays
  `true`). Wired into `vault-discovery.mjs`, `plugins.mjs`, and `nl-intent-bridge.mjs` adapters;
  strictly availability-only and never bypasses Hard Gates.
- **Zero-Dep Post-Hard-Gate JitRL Online Scheduler (`jitrl-scheduler.mjs`)**: Added time-decayed
  empirical-Bayes non-parametric advantage + UCB exploration strictly downstream of deterministic
  Hard Gates (24h half-life, byte/line-bounded companion ledger reads), wired into
  `vault-routing.mjs` (`proposeRoute` + `behavioral-gate` risk dampening) and cross-task RFC 0004
  advisory mode hints (`suggestDecisionModeHint`, respecting `excluded_modes` and `exhausted`).
  Evaluated causally on 71-day 4-host real trajectories (`eval/jitrl-online-arena.mjs`):
  Pre-Query Top-1 `30.43% -> 48.70%` (+18.27pp, `0%` violations), Query-Time Top-1
  `96.32% -> 97.68%` (Arena `98.47`, `0.060 ms` P95).
- **Dual-Channel Read-Only NL-to-Assembly Bridge (`nl-intent-bridge.mjs` / `--nl`)**: Added
  bilingual synonym expansion, `time_bias` (`latest_override` / `counterevidence_audit` /
  `balanced`) soft ordering in `assembly.mjs`, credential redaction (including external adapter
  `sk-*`/`ghp_*`/`AIza*`/`Bearer` filtering), prompt-injection quarantine (`taint:
  untrusted_injection`), and circuit-broken lexical fallback.
- **All v0.5 Dual-Review Minors, Live Dogfooding & Runner Stability**: Enforced root/companion
  disjointness on all loaded registries, per-file `realpath` containment on
  `policy.control.jsonl`, fail-closed forged `vault rollback` validation (`exit=1`), explicit
  `lexical_truncated` + `bytes_scanned` diagnostics, accurate 3 MiB tail `skipped_oversized`
  counting, `oc decide` `checkpoint.created` origin enforcement, `--untracked-files=no` +
  `1500ms` bounded git discovery (`11s -> 0.8s` on large dirty repos), NL lexical per-file
  diversity & `import` demotion, `plugins.mjs` first-stage `budgetMs` jitter fix, and bounded
  parallel test runner (`--test-concurrency=8`, `test:serial`, streaming subtests in
  `start-ingest.acceptance.test.mjs`). See `docs/ocerina-v06-closure-report.md`.

## 0.5.0

- **RFC 0004 Decision Node & FreeHand Real Wire**: Implemented `decision-node.mjs` and
  `cli/decision-cmd.mjs` (`oc decide|assist-check|rollback|escalate|receipts`), deterministic
  hash-chained decision & read-only redacted corpse ledgers, O(1) tail hashing (`ledgerTailFast`),
  fail-closed `escalated` terminal state enforcement across `selectMode`, `makeAssistRequest`,
  `applyActions`, and `rollbackToCheckpoint0`, strict RFC 5.2 action-item field whitelist,
  duplicate `checkpoint_id` prevention, corpse path-traversal validation, circular-reference
  redaction guard, and real FreeHand stdin wire (`hooks/freehand-adapter.mjs`).
- **Multi-Vault Metadata Routing & Real Multi-Repo Discovery**: Added `vault-routing.mjs`,
  `vault-discovery.mjs`, `cli/vault-cmd.mjs` (`oc vault discover|registry|list|propose|validate|
  assemble|rollback`), and hard-gated shadow `assembly.mjs` with strict metadata-only descriptor
  whitelists, case-normalized content key rejection, 1-to-3 hop BFS routing, true return-direction
  `ReturnPointer` & `return_chain` unwinding (strict key whitelist), cryptographic `RouteCommit`
  canonical proposal binding & `proposalLookup`, mandatory `registry_hash` & commit-receipt hard
  gates, explicit empty-scope fail-closed, single-spawn `git --no-optional-locks status
  --porcelain=v2 --branch` + pure-Node `.git/HEAD` companion reads, persistent full tombstone sets,
  unified `256 KiB` / `500`-line / `4 KiB` bounded ingest reads across CLI & discovery, and a
  `2 MiB` lexical scan total-byte cap.
- **CLI Modularization & Hardened Opt-In Multi-Vault MCP**: Split `bin/aperture.mjs` (1738 -> 72
  lines) into `cli/{args,state,generic-cmd,vault-cmd,start-check-cmd,ops-cmd,decision-cmd}.mjs`.
  Kept default `bin/aperture-mcp.mjs` frozen at 4 tools while adding opt-in `--vault-tools` /
  `APERTURE_MCP_VAULT_TOOLS=1` exposing 5 strictly read-only multi-vault tools with default
  workspace/cwd realpath containment (`--allow-external` opt-out), 2nd-order registry/spec root &
  companion junction/symlink/dangling rejection, zero-file-head-echo JSON error sanitization, and
  flag-injection guards.
- **Temporal Conflict-Aware Assembly & Advisory Behavioral Gate (Arena v2)**: Promoted Colab Tesla
  T4 fitted `ROUTE_SCORE_WEIGHTS` (`vault-routing.mjs`) and 10-weight conflict-aware
  `ASSEMBLY_SCORE_WEIGHTS` (`assembly.mjs`) with automatic superseded-to-`tail` counterevidence
  demotion (`45/100 -> 100/100` on `eval/longmemeval-conflict-arena.mjs`), plus read-only advisory
  `behavioral-gate.mjs` trained on strictly causal real multi-host transitions
  (`docs/ocerina-real-multihost-arena-v2.md`).
- **Atomic Owner-Verified File Locks & Concurrency Hardening**: Extracted `file-lock.mjs` with
  unique owner-token release checks, atomic rename stale-lock recovery, Windows case-insensitive
  re-entrancy, NTFS `EEXIST/EPERM/EACCES/EBUSY` retry with fast-fail on read-only directories,
  and serialized companion/ingest/decision/corpse ledger writes (`concurrency-race.test.mjs`).
- **Generic Privacy Alignment & Dual-Peer Pre-Merge Verification**: Aligned `generic.mjs`
  (`oc f`/`oc r`) and `m2-policy.mjs` sensitive filters (`home/.memory`, `.ssh`, `.gnupg`,
  `*.env`, `.secrets`/`.credentials`, `id_ed25519/ecdsa/dsa`, `*.pfx`, symlink containment,
  forgotten ingest raw masking), added `security-hardening.test.mjs`, and added standalone
  evaluation harnesses (`eval/human-sim-harness.mjs`, `eval/ab-contrast-benchmark.mjs`,
  `eval/algorithm-arena.mjs`, `eval/longmemeval-conflict-arena.mjs`) plus
  `docs/ocerina-v05-landing-report.md`.

## 0.4.0-alpha.1

- Added the read-only `aperture probe` memory pointer surface with approved-provider
  consent boundaries, concurrent global budget deadlines, generic-json adapters (Mem0,
  Zep/Graphiti, official MCP server-memory, Letta/vector arrays), auto-ledger headers,
  RRF ordering, counterevidence/conflict preservation, and an explicit warning when
  `max_packets` omits valid counterevidence.
- Split probe adapters and ranking into `probe-adapters.mjs`, added explicit credential
  signature redaction (`[redacted-credential]`) without dropping approved prose, and
  capped provider output, oversized packets, and `--full` summary expansion.
- Added `windowsHide: true` to all production and test process spawns, a static spawn
  guard, grouped human `aperture help`, and a zero-dependency read-only `aperture nav`
  menu/catalog that never blocks non-TTY stdin.
- Added the outer reality layer: append-only doorplates (`doorplates.jsonl`) opened via
  `oc open <ref>` with explicit `active` / `expired` / `revoked` status, `start --expires-at
  <ISO>` append-only expiry updates, the drift `reality-ledger.jsonl`, and
  `runtime-receipts.jsonl` that no longer grows on idle unchanged watch ticks.
- Added the `oc` short alias for `aperture` and the FreeHand thin hook recipe
  (`hooks/freehand-adapter.mjs` and `docs/freehand-adapter.md`) requiring an explicit disjoint
  `--companion`, validating `--ttl` before lease reuse, and ignoring business-repo
  `aperture.policy.json`.
- Hardened auto-plugin startup with a 2000 ms default budget, explicit small-budget timeout
  degradation coverage, and trusted-registration disclosure for `side_effect: "none"`
  `stdio-oneshot` plugins; `npm test` now uses `node --test` auto-discovery.
- Adopted RFC 0004 (capability-aware tapering and LoRA assist protocol) as a specification
  draft pending main-repo implementation, and removed internal branch names from release docs.

## 0.3.1

- Promoted zero-process hook-driven `watch tick` as the cross-host default, added `mode` and
  `liveness: "hook-driven"` to watch status/check, and enabled automatic stale-lease takeover on
  `watch start`.
- Added read-only `aperture vault gc --plan` to audit orphan/incomplete vaults and stale watch leases.
- Added receipt negative-feedback auto-backoff (`delivered >= 5 && opened === 0`), fixed
  `aperture open <projection-ref> --json` to emit valid JSON, added multi-term `open --query`
  matching, and exposed plain `ttl_left` + `last_changed` (covering added, modified, and removed
  files) on watch status/check.

## 0.3.0

- Added bounded autonomous Watch Lease bookkeeping with hook-driven ticks and detached short-lived polling.
- Added RFC 0002, watcher status fields, journal projection, and privacy-filtered file/plugin deltas.
- Refined the component self-reminder and aligned release documentation.

## 0.2.1

- Fixed a Windows cross-drive P0 bug in `m1-5-companion.mjs` where a business repository on
  `D:\` and default companion vault on `C:\` were falsely rejected as nested directories.
- Refined the honest boundary wording to distinguish manual ritual `ingest-hook` overhead
  from zero-ceremony telemetry usage.

## 0.2.0

- Added the independent `aperture-mcp` JSON-RPC shell with four stable tools and on-demand self-affordance descriptions.
- Added declarative pipe/advisor plugins with oneshot, resident JSON-RPC, and loopback HTTP
  transports, strict `plan -> approve --plan-hash` binding (URL, command, args, cwd, scope),
  auto-projection of safe plugins into `start`, and zero-pollution uninstall inspection.
- Added 1-line `[COMPONENT]` self-affordance and `available_component` metadata on `start` frames.
- Added the zero-dependency `todo-watcher` example and end-to-end transport/MCP tests.
- Documented verified negative boundaries (skip manual ritual logging during short single-file static sprints).

## 0.1.0

- Unified the release metadata and added `bin/aperture.mjs --version` validation.
- Documented the Start Page CLI, breath mode, post-compact rehydration, Tier 1 hook
  bridges, weak-semantic receipts, dual-hash frame interoperability, and read-only
  `uninstall --plan`.
- Added the standalone `skills/intent-translator/` component template.
- Recorded sensitive subtree skips in P3 directory scans without exposing skipped paths.

## 0.3.0 (historical)

- Added dependency-free loopback runtime for tool, hook, skill and adapter manifests.
- Added append-only JSONL lifecycle, invocation, receipt, emitted-event and hook-proposal records.
- Added deterministic replay of component state, call receipts and proposals.
- Added hard scope, lifecycle, write declaration and idempotency checks.
- Added CLI and self-test fixtures.

- Fixed revoke as terminal and non-revivable. Enable now rejects revoked components and replay ignores any malformed post-revoke enable event.
