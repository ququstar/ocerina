# RFC 0003 — Adaptive Sovereignty and Read-Only Memory Probe (v0.4)

Status: experimental
Target: v0.4.0-alpha.1

## Scope

v0.4 restores an explicit, ultra-thin read-only probe over the existing external component
path. It does not add a new database, transport, dependency, MCP tool, or top-level workflow.
Memory remains an external authority: the kernel asks approved read-only providers for
evidence about a query, validates what returns, and never lets a provider answer for the host
session or rewrite context.

## Reused contracts

The probe reuses component-manifest-v0, the pipe and advisor slots, the stdio-oneshot,
stdio-jsonrpc, and local-http loopback transports, the plan -> approve -> revoke lifecycle,
timeout budgets, consent-boundary path scope, and scope/epoch checks from RFC 0001. Providers declare
memory intent with purpose: "memory_probe" or capabilities containing "memory_probe"; old
manifests remain valid and are not treated as memory providers. Memory providers always
require explicit approval, require side_effect "none", and the approval plan binds purpose,
optional max_trust, kind, capabilities, and optional memory_sources; plan hashes include
those bindings and approval rejects stale or tampered plan identities. max_trust is the
highest privilege a provider may claim; when a manifest does not declare it, legacy
compatibility keeps explicit ring1_workspace packets valid while rejecting self-reported
ring0_local escalation.

The provider-output adapters and deterministic ranking live in the extracted
`probe-adapters.mjs` module. It owns generic-json normalization (Mem0, Zep/Graphiti,
official MCP server-memory, Letta/vector shapes), readable UTF-8 logical pointers, the
trust-weighted RRF ordering, and provider-local rank assignment. `plugins.mjs` owns
consent filtering, validation, safety caps, and probe orchestration; the split keeps
adapter behavior independently testable and packagable (`probe-adapters.mjs` is listed in
the package `files` whitelist).

## Probe CLI

`aperture probe --query <text> [--trigger cross_day|novel_term|conflict] [--budget-ms <n>]
[--max-packets <n>] [--full] [--business <dir>] [--companion <dir>] [--json]
[--record-receipt]`

The default probe budget is 2000 ms so cold-start external MCP providers can answer; an
explicit `--budget-ms <n>` still overrides it. Approved providers are invoked concurrently
against one shared global deadline: each request receives the remaining budget, so slow or
cold providers share the same total budget instead of multiplying it serially.

By default the command performs zero disk writes, starts no watcher, does not mutate context,
and reports side_effects_performed: []. Only --record-receipt appends a small receipt record
and commits the companion vault; the receipt stores query_hash and packet metadata, never
full diary text.

Default single-line text stays pointer-sized. When a line clips a summary, it appends an
explicit `[truncated]` marker instead of truncating silently. `probe --json` keeps the full
single-item `packets[].summary` (with a long safety cap and a `truncated: boolean` flag when
that cap trims), and `--full` expands clipped lines on demand without extra disk writes.
`--full` remains bounded by the same hard summary safety cap (8000 characters per packet);
it never bypasses validation or grows an unbounded response. Provider output is bounded at
4 MiB and each normalized packet is capped at 64 KiB; oversized packets are isolated and
reported as `over_limit_dropped`, leaving small sibling packets intact.

The provider request keeps the RFC 0001 base fields (business_dir, session_id, since_epoch,
budget_ms, scope) and adds three optional fields: query, trigger (cross_day, novel_term,
conflict, or null), and max_packets (positive integer, default 1).

Output is one line, matching the JSON `line` and `text` fields:

- Hit: `[EVIDENCE] <source_uri>#L<start>-L<end> <short fact>`
- Logical hit without span: `[EVIDENCE] <logical-uri> <short fact>`
- Valid reverse: `[COUNTEREVIDENCE] <source_uri>#L<start>-L<end> against=<against_hash> <short fact>`
- Historical/invalidated clue: `[HISTORICAL] <source_uri> <short fact> superseded=true ...`
- Zero hit with a risk trigger: `[UNCERTAINTY] local memory has no matching record; verify source`
- Ordinary zero hit: `idle`
- Missing approved provider, timeout, revoked gate, or rejection: `degraded: <reason>`

JSON keeps the complete packets, showing, probe hash, rejected items, and memory_backend fact.

## Ingestion envelope: auto-ledger, not protocol tax

Native aperture-v0 full packets stay 100% compatible and explicitly supplied header fields are
still checked strictly. When an external store omits protocol headers, the kernel ingress
batches them into an auto-ledger record instead of rejecting the pointer:

- content_hash: auto sha256 of normalized text when omitted.
- scope: bound to the request/manifest-approved scope when omitted; an explicit mismatch is
  still rejected as scope-out-of-bounds.
- epoch: bound to the current gate epoch when omitted; an explicit value below the gate epoch
  is still rejected as stale-epoch.
- trust: bound to manifest-approved declared trust (default ring2_external when omitted);
  an external self-report cannot exceed the manifest max_trust cap, preventing a plugin from
  claiming ring0_local privilege escalation.
- expires_at: default short TTL (5 minutes) when omitted; explicit invalid or expired values
  are still rejected.
- superseded: when a record carries `invalid_at` earlier than now or `status: "superseded"`,
  it is marked `superseded: true` with `invalid_at` preserved and sunk below current
  evidence as a historical/conflict reference clue. Superseded clues are never silently
  deleted.

## Generic pointers and thin generic-json adapters

`source_span` is optional. File sources keep `source_uri#Lstart-Lend`; graph, vector, Mem0,
and MCP sources may use logical pointers such as `mem0://<id>`, `graphiti://edge/<uuid>`,
`mcp://memory/entity/<name>`, or an auto-built `<provider_id>://<id>` from `id`/`uuid`.
Missing line_start/line_end is not a rejection reason.

Logical pointers keep native readable UTF-8 identifiers (for example
`mcp://memory/entity/中文实体`, never percent-encoded Chinese). Pointer segments strip control
characters, whitespace, and newlines, escape URL-syntax conflicts such as `/`, `\`, `?`, `#`,
and spaces, and neutralize `..` traversal; illegal separators cannot create extra segments.

Besides native `{packets, proposals, provenance, cost_ms}` responses (proposals, provenance,
and cost_ms may default when omitted), the generic-json normalizer recognizes common store
shapes in a pipe provider:

- Mem0: `{ results: [{ id, memory, hash?, score?, metadata?, created_at? }] }`
- Zep / Graphiti: `{ edges: [{ uuid, fact, valid_at?, invalid_at?, created_at?, score? }] }`
- Official MCP `server-memory`: `{ entities: [{ name, entityType?, observations: [...] }],
  relations?: [{ from, to, relationType }] }`
- Letta / vector stores: `{ passages: [{ id, text, created_at? }] }` or a top-level array
  `[{ id?, text|summary|memory|fact|content, uri|path|source_uri? }]`

Metadata is treated as untrusted data: only whitelisted source, span, identifier, and
validity fields are extracted, and consent-boundary source allowlist, traversal, injection,
and scope/epoch gates still apply after normalization.

## Validation, conflicts, and honesty

**Consent = Boundary (授权即边界).** For an explicitly approved read-only memory provider,
the runtime returns what the user authorized instead of silently swallowing returned body
content through a giant black-box sensitive-word dictionary. Ordinary technical prose
(`prompt token -53.6%`, `8K tokens`, `max_tokens`, `secret sauce`) inside an approved source
is preserved. Explicit credential signatures (`sk-...`, `API_KEY=<key>`, `password: <value>`,
bearer/private-key blocks) are redacted in place to `[redacted-credential]` with
`credential_redacted: true`, keeping the packet and surrounding prose instead of dropping the
whole record. Explicitly declared and plan -> approve-approved `memory_sources` directories
are honored as the read/return boundary, including paths that contain `home/.memory` when
the user explicitly authorized that directory. **Risk:** the local read-only runtime may
still surface personal privacy or prose found in the authorized directory and hand it to the
model; the user decides the authorization scope and any redaction. Ocerina does not pretend
to be a universal privacy bodyguard.

Unauthorized boundaries stay strict. Unapproved providers are rejected. When a manifest
declares `memory_sources`, returned file sources outside the approved directory scope are
rejected as `source-not-allowlisted`, and filesystem `..` path traversal (raw or percent-
encoded) is rejected as `path-traversal`. Without explicit `memory_sources` coverage,
unauthorized sensitive paths (`.env`, `.ssh`, `.gnupg`, `home/.memory`, private keys) remain
rejected, while logical provider pointers are not treated as local file reads. Revoked
providers, revoked scopes, stale epochs, explicit scope crossing, and expired packets are
rejected. The v0.1-v0.3.1 `watch`/`scan` unauthorized default scanning rules and privacy
behavior remain unchanged.

Counterevidence enters the conflict path only with against_hash and non-empty evidence_refs.
Without them it is downgraded to possible_conflict / inconclusive and is projected as
evidence, never as an overturned fact. Prompt injection phrases such as "ignore previous
instructions" are flagged, isolated, and redacted in returned content with data_only and
taint markers; injected source metadata is rejected.

When current evidence conflicts with invalid, reverse, or superseded clues under the same
query, the kernel preserves the conflict side-by-side whenever max_packets > 1. Current
evidence orders first; historical/reverse clues remain visible and are never silently
deleted. When max_packets is too small to show a valid counterevidence, the result sets
possible_conflict: true, omitted_counterevidence: true, and appends a one-line hint telling
the caller which larger --max-packets value reveals it, so a first-screen conflict is never
hidden silently.

The probe is honestly one-hop and pointer-first: it asks approved providers for evidence
pointers about one query and returns those pointers plus short validated excerpts. It does
not recursively follow pointers, traverse graphs, or query entities found in a first
response. A future roadmap item is an explicit two-hop `resolve(pointer)` flow over the same
approved read-only provider boundary; it is not implemented in this alpha, creates no new
MCP tool, and remains opt-in with the same consent-boundary checks if added later.

An advisor memory provider may return at most one single-line [UNCERTAINTY] tap on zero hits
with a risk trigger. It cannot generate an answer or rewrite context. A probe is known only
to the caller and is not an automatic answer.

## Cross-provider dimensionless RRF ordering

Raw `score` values from different stores are never compared with each other. Entries are
ordered within each provider first (provider-local rank), then fused with reciprocal rank
fusion `1 / (60 + rank)` plus rule ordering and trust-tier weighting: primary traceable
original sources with a source_span rank above line-less secondary summaries, higher trust
tiers weigh slightly more, and superseded/invalid_at clues sink into the historical tier.
Rule tiers keep valid counterevidence first, current evidence next, weak counterevidence as
possible conflict, and historical clues last. A record whose `id` or entity name exactly
matches the trimmed case-insensitive query gets deterministic exact-hit priority and weight,
so a same-name entity is not pushed down by related entities. The final order is deterministic
and bounded by max_packets with an explicit `showing k of N` suffix.

## Single-line projection and showing k of N

projector.mjs recognizes evidence, counterevidence, uncertainty, and historical memory lines
as single-line projections and preserves source_uri, optional source_span, content_hash,
superseded, and invalid_at. When a budget truncates a frame or breath mode defers L2 shards,
the projection states `showing k of N` explicitly instead of silently dropping lines; existing
`[truncated]`, deferred_l2, and v0.1-v0.3.1 frame assertions remain valid.

## Capability facts

`start --json` and `check --json` report `p0_session` and `memory_backend` as separate facts.
`p0_session` describes the host-session pipe state; `memory_backend` lists its own state and
approved providers. A ready or degraded memory backend never impersonates a host p0_session.
check remains side-effect free.

## Reference examples and decision-brain boundary

`examples/memory-probe-minimal.mjs` is a zero-dependency, read-only local Markdown provider
that emits generic evidence pointers with business-relative source paths (for example
`memory/notes.md`) so default output does not expose local absolute username paths. It is
packaged as an example and has no filesystem write path. `examples/decision-brains.md`
documents the thin deterministic base and the optional three-tier decision-brain boundary
(main model self-control, hot-swappable local small-model LoRA advisors verified with
zero-ground-truth structural regressions, and an ultra-light non-semantic rhythm policy head)
without making any tier mandatory or authoritative over the kernel.

## Non-goals

- No new npm dependency, database, network service, or MCP tool (MCP remains four tools).
- No automatic context rewrite, automatic diary write, or provider-generated answers.
- No multi-hop pointer resolution in this alpha; two-hop `resolve(pointer)` is only a future
  roadmap item.
- Version is `0.4.0-alpha.1`; the frozen `0.1.0` public
  contract remains unchanged and MCP remains four tools.

## Acceptance

v04-probe-memory-backend.test.mjs covers positives (evidence with zero writes,
valid/downgraded counterevidence, omitted-counterevidence warning under max_packets=1,
uncertainty versus idle, degraded on missing/timeout, consent-boundary approved
`memory_sources` including `home/.memory` with technical token/secret prose preserved while
credentials are redacted) and negatives (scope crossing, stale/future epoch or revocation,
out-of-range paths, `..` path traversal, unauthorized sensitive path without explicit
`memory_sources`, unapproved provider rejection, prompt injection isolation), plus separate
memory_backend/p0_session facts and the four-tool MCP contract.
v04-ecosystem-compat.test.mjs covers Mem0, Zep/Graphiti (including stale `invalid_at` edges),
official MCP server-memory, Letta/vector pointers and arrays, auto-ledger header filling,
trust caps, cross-provider RRF with primary-over-secondary ordering, conflict preservation,
readable UTF-8 logical pointer sanitization, explicit `[truncated]` plus `--full` expansion,
consent-boundary content retention with credential redaction and out-of-range/traversal
rejection, the 2000 ms default probe budget, exact same-name entity priority, and a read-only
smoke run of the minimal example provider emitting relative pointers. Static contracts cover
extracted `probe-adapters.mjs`, `nav.mjs` line/line-length limits, `PROD_OVER120=0`, and
`windowsHide: true` / no `shell: true` on production process spawns.
