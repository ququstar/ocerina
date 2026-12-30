---
name: ocerina-hud
description: >
  Component-first HUD fallback skill for {{PRODUCT_NAME}} (Aperture Context Runtime).
  When a host does not inject native PreCompact/SessionStart hooks, this skill provides
  equivalent governance: post-compaction Start Page rehydration, anti-blind-trust nudging
  with user/agent choice restoration, breath-mode flow protection, and deep-call L2 pop.
---

# {{PRODUCT_NAME}} HUD · Component-First Fallback Skill

> **Availability level**: Document level (works standalone without kernel hooks) →
> upgrades automatically to Protocol / Managed level when `{{APERTURE_BIN}}` and a companion
> vault are present. Never hardcode personal paths or secrets into this template.

## Placeholders (fill per host / workspace, or render via installer)

| Placeholder | Meaning | Example |
|---|---|---|
| `{{PRODUCT_NAME}}` | User-facing product/display name (never hardcoded in kernel) | `Ocerina` |
| `{{APERTURE_BIN}}` | Executable command or node entry for the runtime CLI | `aperture` or `node <repo>/bin/aperture.mjs` |
| `{{SESSION_ID}}` | Stable session/workspace identifier for per-session quiet state | `agent-workspace-01` |
| `{{WORKSPACE_DIR}}` | Target business/project directory (defaults to current working dir) | `.` |
| `{{PRIVATE_PATH_PATTERNS}}` | Extra private-memory globs that must never be scanned | `*/home/.memory, .ssh, .gnupg` |

## Purpose & Scope

- Keep the agent's **world coordinates** honest across context compaction, long threads, and
  multi-agent concurrent edits without breaking flow.
- Act as a read-only **HUD / Start Page** ("record trials, edit attention"), never a
  steering-wheel-grabbing autopilot.
- Enforce **component-first graceful degradation**: if native host hooks are missing, the
  agent runs the same governance steps via CLI/skill triggers.

## Triggers & Actions

### 1. Post-Compaction / Fresh Wake (Context contains compaction summary or fresh session)
Break `quiet` mode so the agent re-reads real world coordinates and available segment refs:
```sh
{{APERTURE_BIN}} start --after-compact --session {{SESSION_ID}} --business {{WORKSPACE_DIR}}
```
- If a `[NUDGE]` block appears (e.g. `post_compact_verify`) and the conversation references
  "yesterday's decision / already merged / previously agreed", **do not blindly agree or
  blindly refuse**. Pick one explicitly:
  1. Trust the counterpart and proceed directly.
  2. Verify first via `{{APERTURE_BIN}} open --query <keyword>` (or direct source read).
  3. Mute this nudge cleanly via `{{APERTURE_BIN}} start --mute-nudge <nudge_id>`.

### 2. Normal Flow (Breath Mode — Stay Silent)
During routine reasoning or conversation, do not interrupt flow. If a lightweight status bar
is needed, run breath mode (defers routine L2 changes instead of dumping full output):
```sh
{{APERTURE_BIN}} start --mode breath --session {{SESSION_ID}} --business {{WORKSPACE_DIR}}
```

### 3. Pre-Deep-Call / Pre-Write Checkpoint (Before commit, config edit, or cross-dir action)
Pop deferred L2 items and check companion ledger & liveness (`alive | degraded | dead`):
```sh
{{APERTURE_BIN}} start --mode breath --deep-call --session {{SESSION_ID}} --business {{WORKSPACE_DIR}}
{{APERTURE_BIN}} check --business {{WORKSPACE_DIR}}
```

### 4. On-Demand Provenance Lookup
Expand a specific projection ref, segment ref, or search stored segments without loading full logs:
```sh
{{APERTURE_BIN}} open <ref> --business {{WORKSPACE_DIR}}
{{APERTURE_BIN}} open --query <keyword> --session {{SESSION_ID}} --business {{WORKSPACE_DIR}}
```

## Boundaries (Non-Negotiable)

- **Read-only observation**: `start`, `open`, and `check` must never mutate business files.
- **No private-memory trespass**: never point `--business` at `{{PRIVATE_PATH_PATTERNS}}` or
  another agent's private store.
- **No silent downgrade**: if `liveness` is `degraded` or `dead`, or pipes (`p0`/`p2`/`p4`)
  are missing, report the gap honestly rather than assuming coverage.
- **No blind obedience, no paternalism**: nudges surface options and can always be muted;
  muting is recorded transparently in the companion vault.

## Failure & Degradation Protocol

- **CLI unavailable (`{{APERTURE_BIN}}` missing or exits non-zero)**: stay in Document-level
  fallback—state clearly that runtime HUD is unavailable (`liveness=dead`), verify critical
  historical claims against primary repo/docs directly before writing, and do not fake a check.
- **External pipes missing (`missing_pipe:p2` / `p4`)**: explicitly acknowledge that external
  rumors or peer updates are outside local HUD visibility; use web search or direct read.

## Examples

### Positive Examples
1. **Post-compaction claim check**: Context just compacted; user says "we decided X yesterday."
   Agent runs `{{APERTURE_BIN}} start --after-compact`, sees `[NUDGE] post_compact_verify`,
   checks `open --query X` + primary doc, and answers with verified line numbers.
2. **Pre-commit check**: Before committing on a shared branch, agent runs `--mode breath --deep-call`
   and `check`, confirms `vault_git_consistent: true` and no unseen drift, then commits.
3. **User/agent mutes noisy nudge**: Agent prefers silent wake after repeated compactions,
   runs `--mute-nudge post_compact_verify`, and the mute is auditable in `check`.

### Negative Examples (Do Not Do)
1. **Blindly nodding after compaction**: Seeing a compaction summary and agreeing "yes, we
   finalized that yesterday" without checking refs or primary sources.
2. **Scanning private directories**: Passing another member's `*/home/.memory` or `.ssh`
   directory to `--business` to verify a quote.
