# Changelog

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
