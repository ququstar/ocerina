# Multi-Vault Metadata Routing & Hard-Gated Assembly

> Additive, read-only, zero-dependency multi-vault routing contracts, CLI surface, and
> deterministic assembly hard gates for `aperture-context-runtime` (`aperture` / `oc`).

## Design Boundaries

1. **Metadata-only registry (no universal content index).**
   `VaultDescriptor` and `VaultRegistry` enforce a strict field whitelist (`vault_id`, `root`,
   `companion`, `kind`, `dimensions`, `status`, `capabilities`, `git`, `scope`, `epoch`, `trust`,
   `source_hash`, `parent_vault_id`, `related_vault_ids`, `health`) with shallow primitives only.
   Content stays inside each independent companion repository. Case-normalized content fields
   (`content`, `Content`, `BODY`, `documents`, `files`, `chunks`, `index`, `full_text`,
   `raw_text`, `embeddings`, `content_index`, `payload`, `text`, `snippets`), unknown fields,
   and excessive nesting depth (`> 4`) throw deterministically instead of silently passing.
2. **Reference-only proposals, deterministic hard gate.**
   Models and heuristics may only emit reference-only proposals (`read_only: true`,
   `permissions: []`, `side_effects: []`, `active_vault_switched: false`). Final admissibility is
   always decided by `validateRouteProposal` and `assemble`.
3. **Never auto-switches active vault and never installs live hooks.**
   All CLI commands (`vault registry`, `vault list`, `vault propose`, `vault validate`),
   `commitRouteProposal`, `rollbackRouteCommit`, and shadow `assemble` perform zero active vault
   switches and zero writes to vault roots.

## Read-Only CLI Surface (`aperture vault ...` / `oc vault ...`)

- `aperture vault discover --spec <file> [--home-vault <id>] [--json]` (or repeatable
  `--vault id=path`)
  Synthesize a live, metadata-only `VaultRegistry` directly from real local Git repos and
  companion vaults (HEAD SHA, dirty count, companion epoch, revocation state, online/offline
  status) with zero file-body indexing and zero writes.
- `aperture vault registry --registry <file> [--home-vault <id>] [--json]`
  Load and verify a metadata-only vault registry JSON file (`[...]` or `{ descriptors: [...] }`).
- `aperture vault list --registry <file> [--kind <kind>] [--status <status>] [--scope <pattern>]
  [--allowed-scope <pattern>...] [--trust <ring>] [--json]`
  Filter metadata descriptors without reading any vault directory.
- `aperture vault propose --registry <file> --from <vault_id> [--dim key=value...]
  [--kind <kind>] [--reason <text>] [--epoch <n>] [--max-hops <1..3>]
  [--allowed-scope <pattern>...] [--trust <ring>] [--revoked-vault <id>...]
  [--home-vault <id>] [--expires-at <ISO>] [--now <ISO>] [--json]`
  Rank deterministic 1-to-3 hop candidates over registry topology (`parent_vault_id` /
  `related_vault_ids`) and emit a signed `RouteProposal` (or `degraded` with `fallback_home`).
- `aperture vault validate --registry <file> --proposal <file|-> [--from <vault_id>]
  [--epoch <n>] [--max-hops <1..3>] [--allowed-scope <pattern>...] [--trust <ring>]
  [--revoked-vault <id>...] [--revoked-route <id>...] [--home-vault <id>] [--now <ISO>] [--json]`
  Validate a proposal file (or piped `vault propose` JSON via `--proposal -`) through the
  deterministic hard gate.
- `aperture vault assemble --registry <file> --proposal <file|-> --from <vault_id>
  [--query <kw>] [--epoch <n>] [--allowed-scope <pattern>...] [--trust <ring>]
  [--revoked-vault <id>...] [--budget-tokens <n>] [--max-packets <n>] [--json]`
  Run read-only hard-gated cross-vault assembly: scans only admitted vaults in the approved route
  (respecting `.env`/sensitive-path exclusion, tombstones, credential redaction, and injection
  tainting), degrades cleanly to `home` with a rollback receipt on any gate failure, and never
  switches the active vault.

- `aperture vault rollback --commit <file|-> [--registry <file>] [--reason <text>]
  [--home-vault <id>] [--epoch <n>] [--now <ISO>] [--json]`
  Generate a deterministic, zero-side-effect `route.rollback` receipt revoking every return
  pointer in a committed transition (or piped `vault assemble` envelope).

## Opt-In Read-Only Multi-Vault MCP Surface

Default `bin/aperture-mcp.mjs` keeps the frozen 4-tool contract (`aperture_start`,
`aperture_check`, `aperture_open`, `aperture_ingest`). Starting the server with
`--vault-tools` or `APERTURE_MCP_VAULT_TOOLS=1` adds five strictly read-only, non-switching
tools: `aperture_vault_discover`, `aperture_vault_list`, `aperture_vault_propose`,
`aperture_vault_validate`, and `aperture_vault_assemble`.

## Deterministic Ranking & Scoring (Colab Tesla T4 Fitted)

- `ROUTE_SCORE_WEIGHTS` in `vault-routing.mjs` uses ListNet-fitted zero-dependency linear weights
  with per-candidate `score_breakdown` (held-out Top-1 `90.9%` vs `85.4%` hand-tuned, `0.0%`
  hard-gated adversarial violations across 6,000 simulated multi-hop queries).
- `ASSEMBLY_SCORE_WEIGHTS` in `assembly.mjs` adds trust-tier and route-affinity terms (held-out
  Top-1 `87.5%` vs `72.0%` hand-tuned, NDCG@3 `0.9964`) while preserving deterministic slot order
  and budget caps.

Example pipe:

```bash
oc vault discover --spec ./topology.json --json > ./live-registry.json
oc vault propose --registry ./live-registry.json --from home --dim project=ocerina --dim scene=study --json \
  | oc vault assemble --registry ./live-registry.json --proposal - --from home --query "needle" --allowed-scope "scope:ocerina:*" --json
```

## Hard Gates & Assembly Integration (`vault-routing.mjs` + `assembly.mjs`)

- **Topology & hop cap:** 1 to 3 hops (`MAX_ROUTE_HOPS = 3`). Loops (`route-loop`), 4+ hops
  (`max-hops-exceeded`), and unlinked jumps (`disconnected-hop`) are rejected.
- **Scope, trust, epoch & revocation (unified gate):** `proposeRoute`, `validateRouteProposal`,
  `commitRouteProposal`, `validateReturnPointer`, `resolveFallbackHome`, and `assemble` share
  one deterministic hard gate enforcing exact/wildcard `allowedScopes` (`scope-denied`),
  minimum trust ring (`trust-below-meet`, supporting `ring0_local` / `ring0_system` >
  `ring1_workspace` > `ring2_external` > `ring3_untrusted`), proposal/pointer/per-hop vault
  `epoch` (including `home` fallback epoch inheritance), `registry_hash` drift, revoked vaults
  (`vault-revoked`), revoked routes (`route-revoked`), and strict `ReturnPointer` schema +
  mandatory registry verification (`return-pointer-schema-invalid`, `registry-required`,
  `return-pointer-revoked`, `return-pointer-expired`, `return-pointer-hash-mismatch`).
- **True return-direction `ReturnPointer` & rollback:** `transition` records forward entry
  (`direction: 'forward'`, `home -> project -> study`), while `return_pointer` (`study -> home`)
  and `return_chain` (`study -> project`, `project -> home`) carry explicit `direction: 'return'`
  with `return_from_vault_id` / `return_to_vault_id`. When a transition or return pointer fails
  hard-gate checks inside `assemble(...)`, non-home packets are excluded (`route_rejected` /
  `vault_revoked` / `return_pointer_invalid`), `route.status` degrades to `degraded_home` when
  an epoch-valid active `home` exists (otherwise `rejected`), and committed routes receive a
  deterministic `route.rollback` receipt (`rollbackRouteCommit`) revoking every return pointer.
- **Discovery safety & hard budgets (`vault-discovery.mjs`):** `discoverVaultDescriptor`
  requires non-empty absolute `spec.root` (no CWD fallback, no `..` traversal, optional
  `allowedRoots` containment, disjoint `companion`), uses `git --no-optional-locks` (zero
  `.git/index` touch), imports zero CLI/entrypoint modules (bare import safe when
  `process.argv[1]` is undefined), and caps `ingest-hook.jsonl` reads by byte (`256 KiB`), line
  (`500`), and per-segment (`4 KiB`) budgets.
