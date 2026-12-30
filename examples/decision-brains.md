# Decision Brains: Thin Deterministic Base + Pluggable Three Tiers

This note is architecture guidance, not a hidden model or a required runtime component.
Aperture stays a thin, deterministic, auditable base. Optional decision "brains" can plug
into it in three tiers without becoming authorities over the kernel or the user's context.

## 1. Thin deterministic base (always on)

Responsible for: framing, limits, receipts, privacy guards, scope/epoch gates, read-only
probe ingress, and explicit projection.

- Deterministic and replayable: the same inputs produce the same frame, ordering, and hash.
- Observes and points; it never rewrites, deletes, summarizes away, or invents memory.
- Bounded by budget: truncation is always explicit (`showing k of N`), never silent.
- Honest degradation: missing, stale, conflicting, or forbidden evidence is reported as-is.
- Zero dependence on the brains below: if all optional tiers are absent, the base still works.

## 2. Tier 1 — Main model self-control (host side)

Responsible for: understanding intent, deciding whether to probe, and choosing how to act
on returned pointers.

- Reads short evidence lines, not hidden chain-of-thought; treats external memory as data.
- Must verify sources before trusting claims, especially after compaction or conflicts.
- Does not author, edit, or suppress kernel evidence; conflicts stay side by side.
- No privilege escalation: self-declared trust cannot exceed the manifest-approved trust.

## 3. Tier 2 — Local small model LoRA hot-swap (optional advisor)

Responsible for: semantic helpers such as re-ranking, compact uncertainty wording, or
normalizing heterogeneous memory into pointer candidates, behind an approved plugin boundary.

- Hot-swappable adapters (for example LoRA weights) are replaceable without kernel changes;
  failures, timeouts, or missing weights fall back to deterministic behavior.
- Zero-ground-truth regression verification: before and after a swap, compare invariants,
  replay hashes, ordering, conflict preservation, redaction flags, and budget behavior on a
  fixed local suite. No human labels are required for these structural checks.
- Read-only and bounded: no network, no disk writes outside authority, no context rewrite.
- Audit trail: plan -> approve -> revoke, with declared max trust and declared sources.

## 4. Tier 3 — Ultra-light non-semantic rhythm policy head (optional policy)

Responsible for: timing, attention, and ceremony — cooldown, absence counters, receipt
backoff, breath vs deep-call, and whether a reminder is allowed now.

- Non-semantic: it never judges truth, importance, or meaning of content.
- No nagging: cooldown, mute state, and negative-feedback backoff suppress repeated taps;
  zero-ceremony flow is the default.
- Policy only: it can gate reminders or budgets, never hide alerts, gaps, or conflicts.

## Composition principles

1. **Do not overreach.** Each tier does only its job; observations stay observations and
   pointers stay pointers. The base never delegates authority to a model or policy head.
2. **No silent truncation.** Any budget, top-k, or lens must state what is shown and what is
   deferred; conflicts and alerts are never dropped silently.
3. **No nagging.** Reminders are optional, rate-limited, mutable, and backed off by silence.
4. **Fail closed and degrade honestly.** Missing backend, timeout, revocation, or invalid
   evidence returns a clear `degraded` / `[UNCERTAINTY]` result instead of guessing.

## Boundary

The three tiers are optional design slots, not mandatory components or dependencies.
Aperture ships no model weights and calls no model by default. Any semantic helper is an
external, explicitly approved component; all core guarantees live in the deterministic base.
