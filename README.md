# Ocerina v0.6.0 — the Start Page for an agent's context

> **Release documentation** for Ocerina `0.6.0` (Aperture Context Runtime). The `0.1.0` public contract remains frozen.
>
> **Naming boundary:** Ocerina is the open-source product facade name only. It is not a
> kernel concept and is not hardcoded into runtime semantics, schemas, environment
> variables, or the CLI. The binary remains `aperture` (`bin/aperture.mjs`; short alias
> `oc`, `bin/oc.mjs`, with the same flags), and the HUD skill uses `{{PRODUCT_NAME}}`
> placeholders so any host can rename the display layer.
>
> This page describes the current CLI and its frozen `0.1.0` compatibility surface. For implemented /
> experimental / missing items and known limits, read [`STATUS.md`](STATUS.md).

Run locally with `node bin/aperture.mjs <command>`, or install globally with `npm install -g .` (or `npm link`) to use `aperture` or `oc`.

## v0.1.0 Frozen Public Contract

This stable release freezes the public surface below. A degraded result is still a successful
execution when the command can report its state honestly.

### CLI commands and exit codes

- `aperture start [--json] [--mode default|focus_only|breath] [--after-compact] [--deep-call] [--force]
  [--expires-at <ISO>]`
  accepts the common `--business`, `--companion`, and `--policy` selectors. It emits a bounded
  Start Page and may write only the isolated companion vault. `--expires-at <ISO>` sets or
  updates the doorplate expiry via an append-only doorplate record; `oc open` then reports
  `expired` once the timestamp has passed.
- `aperture check` accepts the common selectors and emits a side-effect-free JSON gate/liveness
  report.
- `aperture ingest-hook` reads SessionStart/PreCompact JSONL from stdin and accepts the common
  selectors. It emits one canonical record per input line.
- `aperture open <frame_hash_or_unique_prefix> [--list] [--session <id>] [--query <keyword>]`
  accepts the common selectors and resolves projections, frames, segments, or evidence.
- `aperture view [--lens warm|cold] [--mode default|focus_only|breath] [--max-tokens <n>]
  [--mark-seen] [--json]` accepts the common selectors and renders the minimal frame.
- `aperture uninstall --plan` is the only uninstall form in this release. It is read-only.

Successful output, including an honest `degraded` or `dead` liveness report, exits `0`. Usage,
version-metadata, policy, or runtime errors exit `1`. `--version` exits `0` after checking
`package.json` against `VERSION.md`. The optional hook bridge wrappers preserve their host
lifecycle contract and exit `0` when a bridge fails or times out.

### Stable JSON fields

`start --json` freezes `operation`, `changed`, `quiet`, `rehydrated`, `liveness`, `p0_mode`,
`ref`, `text`, `commit`, `degraded`, `capability`, `compile_manifest`, `deferred_l2`, `nudges`,
`nudge_gate`, `muted_nudges`, and `segments`. `check` freezes `operation`, `liveness`, `p0_mode`,
`gate`, `degraded`, `missing`, `business_git`, `vault_commit`, `vault_git_consistent`,
`muted_nudges`, `receipt_summary`, `capability`, `next_step`, and `side_effects_performed`.
Ingest records freeze their envelope/session/segment identifiers, status, reason, normalized text,
raw and normalized hashes, commit, and capability. `open`, `view --json`, and `uninstall --plan`
keep their documented operation/mode or read-only fields and always expose
`side_effects_performed` when applicable.

### Companion layout and component manifest

The companion vault lives outside the business directory at
`$APERTURE_HOME/vaults/<hash12>` (or `~/.aperture/vaults/<hash12>`). Its committed layout is
`companion.json`, `frames.jsonl`, `companion.log.jsonl`, `state.json`, `ingest-hook.jsonl`,
`projections.jsonl`, `.gitignore`, and optional `nudges.muted.json` and `receipts.jsonl`. Local
markers and locks remain ignored. Skills use `component-manifest-v0` with a standalone `SKILL.md`,
explicit `reads` and `writes`, `side_effect`, `triggers`, and an `aperture` optionality/receipt
block. The v0.1.0 runtime has no plugin loader or MCP implementation.

The external plugin and host bridge design is documented separately in
[`docs/rfcs/0001-external-plugin-and-host-bridge-v0.md`](docs/rfcs/0001-external-plugin-and-host-bridge-v0.md)
(implemented in `0.2.x`; not part of the frozen `0.1.0` contract).

## v0.3.x Watch Lease, Vault GC & Feedback Loop (additive, non-0.1.0)

- `aperture watch start|tick|status|stop` defaults to **zero-process hook-driven `watch tick`**
  (the cross-host stable mode; reports `mode: "hook"`, `liveness: "hook-driven"`). Optional
  `--detached` polling with `--ttl`, `--idle-ttl`, and `--until-pid` is host-dependent (some
  agent hosts reap child trees immediately via Windows Job Objects or after several minutes);
  when a detached lease becomes `stale`, a subsequent `watch start` automatically replaces it
  (`replaced_stale_lease`, defaulting to hook mode unless `--detached` is requested). Design:
  [`docs/rfcs/0002-watch-lease-autonomous-bookkeeping.md`](docs/rfcs/0002-watch-lease-autonomous-bookkeeping.md).
- `aperture vault gc --plan [--vault-root <dir>]` defaults to `$APERTURE_HOME/vaults`
  (`~/.aperture/vaults`) and performs a read-only dual audit of orphan vaults
  (missing `business_root`), incomplete vaults (missing/invalid `companion.json`), and stale watch
  leases (dead watcher PID).
- Receipt negative-feedback auto-backoff: when `receipt_summary` shows `delivered >= 5` and
  `opened === 0`, non-forced `start` calls automatically cool down nudges/hints
  (`nudge_gate.backoff.active = true`, `check.receipt_backoff.active = true`) until an `open`
  receipt is recorded or `--after-compact` / `--deep-call` / `--force` is passed.
- `aperture open <projection-ref> --json` emits valid JSON (`{ operation, kind, ref, text }`),
  and `open --query` matches space-separated multi-term queries ranked by hit count.
- Watch status/check also expose a plain `ttl_left` duration string (e.g. `10m`) alongside
  `ttl_left_ms`, plus `last_changed` (union of added, modified, and removed files from the
  latest watch delta) with zero extra I/O.
- Companion vault additions in `0.2.x` / `0.3.x`: optional committed ledger
  `watch-journal.jsonl`, plus gitignored runtime files `watch.lease.json`,
  `watch.start-journal.last`, `plugin-audit.jsonl`, `plugins/`, `*.lock`, and `*.tmp`.

## v0.4 Read-Only Memory Probe (experimental, additive, non-0.1.0)

The v0.4 probe restores read-only memory pointers over the existing external plugin path
without changing the frozen `0.1.0` contract, the four-tool MCP surface, or the package
version (`0.4.0-alpha.1`; alpha release calibration).

- `aperture probe --query <text> [--trigger cross_day|novel_term|conflict] [--max-packets <n>]
  [--budget-ms <n>] [--full] [--json] [--record-receipt]` is read-only and reports
  `side_effects_performed: []`; only `--record-receipt` appends a metadata-only receipt.
  The default budget is 2000 ms (override with `--budget-ms`). It returns one line
  (`[EVIDENCE]`, `[COUNTEREVIDENCE]`, `[HISTORICAL]`, `[UNCERTAINTY]`, `idle`, or
  `degraded: ...`) and preserves pointers, conflicts, consent-boundary scope, scope/epoch,
  revocation, and prompt-injection guards. Clipped lines carry an explicit `[truncated]`
  marker; `--full`
  expands the full summary on demand, while JSON always keeps `packets[].summary` with a
  `truncated` flag if the long safety cap applies.
- Native `aperture-v0` packets remain compatible. When external stores omit protocol
  headers, ingress auto-ledger fills `content_hash` (sha256 of normalized text),
  `scope`, current gate `epoch`, manifest-capped `trust` (default `ring2_external`),
  and a short 5-minute `expires_at`; explicit wrong scope, stale epoch, unauthorized
  sensitive paths, or injection are still rejected.
- `source_span` is optional. File pointers keep `source_uri#Lstart-Lend`; logical pointers
  (`mem0://<id>`, `graphiti://edge/<uuid>`, `mcp://memory/entity/<name>`, or
  `<provider_id>://<id>`) are accepted and keep native UTF-8 identifiers readable (for
  example `mcp://memory/entity/中文实体`), while escaping URL conflicts and `..` traversal.
  The thin generic-json adapter recognizes Mem0
  `results`, Zep/Graphiti `edges` (including stale `invalid_at` -> `superseded`),
  official MCP `server-memory` `entities`/`relations`, Letta/vector `passages`, and
  top-level arrays.
- **Consent = Boundary (授权即边界).** For an explicitly approved read-only memory
  provider (`plan -> approve` with `memory_sources`), Ocerina reads and returns within the
  authorized scope rather than silently swallowing body content through a giant black-box
  sensitive-word dictionary. Ordinary words such as `prompt token -53.6%`, `8K tokens`,
  `max_tokens`, `secret`, or `password` inside an approved source are returned intact.
  Explicit credential signatures (`sk-...`, `API_KEY=<key>`, `password: <value>`) are
  redacted in place to `[redacted-credential]` with `credential_redacted: true` instead of
  dropping the whole packet. Explicitly declared and approved `memory_sources` directories
  are honored, including directories whose paths contain `home/.memory`. **Risk:** the local
  read-only runtime may surface other personal privacy or prose found in your authorized
  directory and hand it to the model. You decide the authorization scope and any redaction;
  Ocerina does not pretend to be a universal privacy bodyguard.
- Unauthorized boundaries stay strict: unapproved providers are rejected; when a manifest
  declares `memory_sources`, returned file paths outside the approved directories or
  containing `..` traversal are rejected; unauthorized sensitive paths (`.env`, `.ssh`,
  `.gnupg`, `home/.memory`, private keys) stay rejected; scope crossing, stale epoch,
  revocation, and prompt-injection isolation remain enforced. v0.1-v0.3.1 `watch`/`scan`
  default scanning rules are unchanged.
- Cross-provider ranking uses provider-local rank and dimensionless RRF `1 / (60 + rank)`
  with trust-tier weighting preferring primary traceable sources with `source_span` over
  line-less secondary summaries. Exact `id` or entity-name matches (trimmed,
  case-insensitive) receive deterministic priority and weight, so a same-name entity is not
  pushed down by related entities. Superseded clues sink below current evidence; when
  `max_packets > 1` conflicts stay visible side-by-side and are never silently deleted.
- Zero-dependency reference examples:
  [`examples/memory-probe-minimal.mjs`](examples/memory-probe-minimal.mjs) (minimal
  read-only Markdown provider emitting generic pointers) and
  [`examples/decision-brains.md`](examples/decision-brains.md) (thin deterministic base
  plus optional three-tier decision-brain boundaries).
- Status: experimental. Probe output fields may still be calibrated before a public release;
  the probe is an on-demand evidence pointer, not an automatic answer or context rewriter.

## Multi-Vault Metadata Routing (additive, read-only, non-0.1.0)

- `aperture vault discover|registry|list|propose|validate|assemble` (same flags under `oc vault`)
  provides read-only metadata-only multi-vault discovery, deterministic 1-to-3 hop route
  proposals, hard-gate validation (`scope`, `trust`, `epoch`, `revoke`, loop/hop/topology
  checks, and degrade-to-home fallback), and bounded admitted-vault shadow assembly without
  switching the active vault or indexing vault contents. See
  [`docs/vault-routing.md`](docs/vault-routing.md).

## Human navigation (`aperture nav`, grouped help)

- `aperture` / `aperture help` / `aperture --help` prints four groups matching real human
  flow (Start & check, Memory probe & pointers, Plugins & approval, Lease & read-only
  inventory), each with one copy-pasteable example.
- `aperture nav` is a zero-dependency read-only helper. With non-TTY stdin it prints one
  guidance line and exits cleanly without reading stdin; `aperture nav --json` returns a
  structured read-only navigation catalog. On an interactive TTY it shows a minimal numbered
  menu (check, probe, plugin list, watch + vault gc --plan, uninstall --plan, quit). Every
  menu item is a read-only query or `--plan` inspection and never mutates business files.

## What Ocerina is

Ocerina is a local-first **Start Page / HUD** for a working session. Instead of asking
an agent to remember everything after a context reset, it projects a small, bounded
frame from a **companion vault** kept outside the business repository:

- **Start Page (`start`)**: rendered at session start or after compaction.
- **HUD layers**: anchors, alerts, optional nudges, and an IOR/projection summary.
- **Breath mode**: defer low-priority detail until a real deep call.
- **Post-compact verification**: rehydrate the frame and offer an optional
  anti-blind-trust nudge with three explicit choices.
- **Component-first skill**: `skills/ocerina-hud/` works as a standalone document-level
  fallback and does not require the kernel.

The architecture is component-first: the kernel provides context, events, permissions,
lifecycle and replay; skills/hooks/tools are usable without the kernel. In `0.1.0`,
the working entrypoints are the standalone CLI and optional Tier 1 hook bridge scripts
(`hooks/precompact-bridge.mjs` accepting `hook` / `hook_event_name` / `event` / `type`,
and `hooks/session-start-bridge.mjs`). An MCP server or panel UI is not implemented yet.

## 3-minute quickstart

Requirements: **Node.js >= 20**. Git is recommended for the companion vault's local
ledger; without Git, the CLI still runs but reports degraded Git capability. There are
no npm dependencies or install step.

```bash
# From any normal project directory
cd /path/to/your-project

# Point at the checkout's CLI
export APERTURE=/path/to/aperture-context-runtime/bin/aperture.mjs
```

### 1. Open the Start Page

```bash
node "$APERTURE" start
```

On first run this creates an isolated companion vault (default:
`$APERTURE_HOME/vaults/<hash12>` or `~/.aperture/vaults/<hash12>`, never inside the
business repository), scans what is enabled, and prints a Start Page projection ending
with a `Ref projection:<id>` and the matching `aperture open` command.

**Expected first-run state:** without a policy or explicit optional inputs, pipes
`p0`, `p2`, and `p4` are disabled and reported as missing. `liveness` is therefore
`degraded`. This is deliberate honest degradation, not a crash. Enable inputs later with
explicit flags (`--p0-input`, `--p2-archive`, `--p4-shared-dir` / `--p4-roster`) or a
policy.

Useful overrides and forms:

```bash
node "$APERTURE" start --business /path/to/your-project
node "$APERTURE" start --json
node "$APERTURE" start --lens warm          # or --lens cold
node "$APERTURE" start --max-tokens 1200
```

`--business` defaults to the current directory. `--companion` defaults to the isolated
vault above. Policy lookup order is explicit `--policy`, then companion, then business,
then `default-readonly`.

If the projection has not changed, `start` stays quiet and prints a short status such as
`无变化 · Ref ... · 门牌 N 条 (ok=..., blocked=...)`. Quiet markers are per session.

### 2. Check state without side effects

```bash
node "$APERTURE" check
```

`check` prints JSON with `liveness`, `p0_mode`, `missing`, `business_git`, `vault_commit`,
`vault_git_consistent`, `muted_nudges`, `receipt_summary`, `capability`, `next_step`, the gate state, and
`side_effects_performed: []`. It does not advance or write the projection.

### 3. Expand or search evidence

```bash
node "$APERTURE" open projection:<id>
node "$APERTURE" open <frame_hash_or_unique_prefix>
node "$APERTURE" open --query "install" --business /path/to/your-project
node "$APERTURE" open --list --session demo
```

`open` resolves projection refs, frame hashes/prefixes, ingested segment ids, raw or
normalized hashes, and evidence hash prefixes. The `frame-v0` compatibility layer and the
projector use interoperable validation and reject blocked packets before commit. `--query`
returns matching segments with previews and ready-to-run `open` commands.

### 4. Ingest host hook records

`ingest-hook` reads `SessionStart` / `PreCompact` JSONL from stdin. It prints one
canonical JSON record per input line, persists accepted records in the companion vault,
and commits the companion ledger when Git is available.

```bash
printf '%s\n' \
  '{"hook":"SessionStart","session_id":"demo","prompt":"hello from the host"}' \
  | node "$APERTURE" ingest-hook --business /path/to/your-project

node "$APERTURE" start --session demo --business /path/to/your-project
node "$APERTURE" open demo:1 --business /path/to/your-project
```

Record statuses include `ok`, `blocked` (`no-net-savings`), `degraded`
(`timeout-degraded`) and `failed` (`invalid-json`). Prompt wrappers are normalized before
hashing; `raw_hash` covers the original stdin line bytes, including a UTF-8 BOM if
present. Segment ids are `<session_id>:<n>` and increment across runs for that session.
`ingest-hook` does not install itself into a host: the host or caller must pipe JSONL
into it.

Tier 1 host bridges are available as `hooks/session-start-bridge.mjs` and
`hooks/precompact-bridge.mjs`. They are non-blocking wrappers and remain opt-in.
`uninstall --plan` prints a read-only cleanup plan without touching the business
repository. `--version` validates `package.json` and `VERSION.md` agree before printing
the release version.

## Start Page and HUD behaviour

- `start` is the zero-config Start Page; `view` renders a minimal HUD frame and supports
  `--mark-seen`.
- Layers are ranked L0 to L3; anchors and denials surface first, with alerts and
  absences kept visible even in breath mode.
- `--lens warm` (default) or `--lens cold` changes presentation, not underlying state.
- `--max-tokens` bounds the projected frame.
- Business files are read-only. `start`, `ingest-hook`, `scan`, `init` and `sync` may
  write only the isolated companion; `check`, `open`, `replay` and `doctor` are
  read-only, and `view` writes only the seen marker when `--mark-seen` is used.
- A quiet marker is tracked per session; `--force` forces a refresh.

## Breath mode and `--deep-call`

Breath mode keeps a working session light when nothing needs attention:

```bash
node "$APERTURE" start --mode breath --session demo
node "$APERTURE" start --mode breath --deep-call --session demo
```

With `--mode breath`, L2 detail is deferred. When there are no alerts and neither
`--after-compact` nor `--deep-call` is set, output collapses to a single status line:

```text
aperture: degraded (epoch=..., pipes=..., deferred_l2=N, absences=M)
```

`--deep-call` pops the deferred L2 detail (`reason: "deep-call-pop"`) so the agent can
commit to deeper work with the context restored. `--mode` accepts `default`,
`focus_only`, or `breath`. Breath mode does not hide alerts or absences.

## After compaction: rehydrate, then verify

```bash
node "$APERTURE" start --after-compact --session demo
```

`--after-compact` forces a refresh and rehydration. The header becomes
`开始 (压缩后重醒 · 重读坐标)`, and ingested segments can be referenced directly
(for example `demo:1`). This is a **bounded rehydration from stored companion metadata**,
not full transcript recovery: it cannot recover text that was never ingested.

To reduce blind trust after compaction, the projector can attach the optional
`post_compact_verify` nudge (absence `source_reread_missing`). Its built-in wording is
currently Chinese:

> 刚经历上下文压缩：若对方提及“昨天/之前定下的约定”，是否先核验真源再动手？

Three choices are always shown:

1. Trust the counterpart and continue.
2. Verify the source first with `aperture open --query <keyword>`.
3. Mute this reminder with `aperture start --mute-nudge post_compact_verify`.

The nudge is gated with cooldown and absence counters (`cooldown=2`, `maxAbsence=4`
defaults), so an immediate repeat after a nudge is suppressed. Muting is persistent in
the companion (`nudges.muted.json`) and can be reversed with
`--unmute-nudge post_compact_verify`.

Mute state is included in the companion ledger when present. `receipts.jsonl` is also
committed when receipts have been emitted. The ledger remains weak-semantic by design.

## Component-first HUD skill

`skills/ocerina-hud/` is a document-level Skill with a component manifest:

- `SKILL.md`: workflow for post-compaction rehydration, breath mode, deep-call
  checkpointing, source lookup, and failure/degradation behaviour.
- `manifest.json`: schema `component-manifest-v0`, id `aperture.hud.fallback`, version
  `0.1.0`, `requires_core: false`, `aperture.optional: true`, `side_effect: "none"`,
  standalone entry `SKILL.md`, managed entry `bin/aperture.mjs`, triggers
  `post_compact`, `session_start`, and `pre_deep_call`.

Placeholders are filled per host or workspace (no installer exists in `0.1.0`):

| Placeholder | Meaning |
| --- | --- |
| `{{PRODUCT_NAME}}` | User-facing display name (for example `Ocerina`) |
| `{{APERTURE_BIN}}` | CLI command or `node <repo>/bin/aperture.mjs` |
| `{{SESSION_ID}}` | Current host session id |
| `{{WORKSPACE_DIR}}` | Business/workspace directory |
| `{{PRIVATE_PATH_PATTERNS}}` | Host-specific paths that must never be read |

Copy the skill folder into a host's skill directory and substitute these placeholders.
If the CLI is missing or fails, the skill stays at Document level: verify primary
sources directly and report the missing capability instead of pretending the HUD ran.

## Companion Git and privacy

- The companion vault is disjoint from the business repository: the CLI rejects the
  same path or nested paths.
- `init` creates the companion ledger and a local Git repository. Commits are local only;
  there is no remote push or auto-update.
- In `0.1.0`, committed ledger files are `companion.json`, `frames.jsonl`,
  `companion.log.jsonl`, `state.json`, `ingest-hook.jsonl`, `projections.jsonl`,
  `.gitignore`, and the optional `nudges.muted.json` / `receipts.jsonl` files when
  present. Local ephemeral files ignored by Git include `start.last`,
  `start.*.last`, `ior.seen.json`, `nudge.state.json`, `nudge.*.state.json`, `*.lock`,
  and `*.tmp`.
- Git calls use argument arrays through `execFile`-style helpers, never a shell. If Git
  is absent, the vault still works but capability/liveness reports degradation.
- Sensitive targets are denied before reading: home memory directories, `.ssh`,
  `.gnupg`, and credential-like basenames such as `id_rsa`, `.env`, secrets, tokens, and
  credentials. Pipes also reject sensitive or escaping paths. Endpoint userinfo and
  sensitive query keys are rejected.
- P0 consumes only host-exposed structured metadata and explicitly does not read hidden
  chain-of-thought. Zero-config `start` performs no network calls; optional endpoint
  probing in P1/Phase 6 is explicit opt-in.
- Pattern checks are a baseline guard, not a general DLP scanner. Do not point
  `--business` at private memory or credential stores. Text piped to `ingest-hook` is
  normalized and stored in the companion ledger, so treat it as context data.

## Known boundaries and degradation

- **Default degraded liveness is normal.** Without policy/optional inputs, `p0`, `p2`,
  and `p4` are missing. Ingested segments can still produce a local P0 fallback, but the
  scan remains degraded.
- **Compaction recovery is bounded.** `--after-compact` rehydrates stored projections
  and ingested segments; it is not a backup of the full conversation.
- **Weak-semantic receipts.** `receipts.jsonl` records `delivered`, `opened`, `muted`,
  and `unmuted` observations (`rejected` is reserved in `receipt-v0` schema and not yet
  emitted by CLI). It is an audit trail, not a semantic decision log.
- **Host automation remains opt-in.** Tier 1 bridge scripts, the experimental
  `bin/aperture-mcp.mjs` four-tool stdio shell, and read-only `uninstall --plan` are
  present. There is no native auto-install, mutating uninstaller, `apply`, permission
  helper, auto-update, full file parser, or panel UI.
- **Language.** Built-in nudge strings are Chinese in `0.1.0`; nudge ids and CLI
  flags are stable.
- **Release version.** `package.json` and `VERSION.md` are both `0.6.0`.
  `bin/aperture.mjs --version` checks both files and prints the shared value.
- **Avoid manual ritual overhead (verified anti-pattern).** Do not force an agent to run
  repeated manual `ingest-hook` logging during fast iterations without an automated
  telemetry source—in our 20-minute controlled A/B run on the MIT `AI-All-Round-Bench`
  `circuit` task (same model, 7/7 hidden correctness), manual logging with `opened=0`
  imposed ceremony tax (Bare `56.5` vs manual-logging HUD `49.7`). Keep breath flow
  zero-ceremony and invoke on-demand for compaction rehydration, external drift, or
  automated observation pipes.
- **Legacy prototypes pruned.** Early unshipped prototypes (`aperture-doctor.mjs`,
  `aperture-loopback.mjs`, `frames.mjs`, `phase6.mjs`, and pre-v0.1 baseline drafts) have
  been removed from the repository; production paths use `oc doctor` / `topology-doctor.mjs`,
  `projector.mjs` + `assembly.mjs`, and `plugins.mjs`.

Run `npm test` to verify locally; detailed status is tracked in [`STATUS.md`](STATUS.md).

## Optional MCP shell and external plugins

The independent MCP shell exposes exactly four tools. Standard MCP stdio clients (such as
Claude Code or Cursor) can use the same stdio entry:

```json
{"mcpServers":{"aperture":{"command":"node","args":["<package>/bin/aperture-mcp.mjs"]}}}
```

It accepts NDJSON and Content-Length frames and keeps diagnostics on stderr. Place
`component-manifest-v0` manifests as top-level `*.json` files in `$APERTURE_HOME/plugins/`
or an isolated companion `plugins/` directory (subdirectories are ignored). Use
`aperture plugin list` and `aperture plugin test <id>` to inspect and exercise them;
`local-http` and non-`none` side-effect plugins require `aperture plugin plan <id>`
followed by `aperture plugin approve <id> --plan-hash <hash>` bound to the exact URL and
scope. `examples/plugins/todo-watcher/` is the zero-dependency development entry point.

**Trusted registration boundary:** `stdio-oneshot` pipes (and other non-`local-http` pipes)
registered in `$APERTURE_HOME/plugins/` or a companion `plugins/` directory with
`side_effect: "none"` run automatically during `aperture start` without `plan -> approve`.
`local-http`, `memory_probe`, and every plugin with a non-`none` side effect still require
`plan -> approve`. Treat `$APERTURE_HOME/plugins/` (and each companion `plugins/` directory)
as a trusted local registration directory.

## FreeHand-era outer reality layer

Ocerina is a thin outer reality layer for minimal harnesses such as FreeHand. `oc` is a
short alias for `aperture` (same binary and flags), and `oc open <ref>` is the stable
doorplate entry point. Its JSON response carries `scope`, `epoch`, `receipt`,
`hash`, source, and status. Revoked or expired doorplates return that status explicitly,
including after a later `start --expires-at <ISO>` updates the stored doorplate.
Watch changes append `created`, `changed`, and `removed` records with old and new hashes to
the companion reality ledger. Runtime receipts expose session and lease liveness outside a
self-edited transcript and are not repeated on idle unchanged ticks. The thin FreeHand
adapter requires an explicit disjoint `--companion`, validates `--ttl` before reusing an
active lease, and ignores any `aperture.policy.json` in the business repository. See
[`docs/freehand-adapter.md`](docs/freehand-adapter.md) for the hook recipe.
Capability-aware tapering and the optional external LoRA assist protocol are specified in [`docs/rfcs/0004-capability-taper-and-lora-assist.md`](docs/rfcs/0004-capability-taper-and-lora-assist.md); they stay outside the zero-dependency main repo and add no runtime dependency.

The local 4B self-editing cartridge remains an experimental lane. It shares receipt fixtures
with the CLI and is not a runtime dependency or a claim about general model performance.
