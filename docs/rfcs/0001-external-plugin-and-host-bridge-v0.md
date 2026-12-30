# External Plugin and Host Bridge v0

Status: experimental
Target: v0.2+

## Scope and honest boundary

This RFC records the external integration contract for a future release. The `0.1.0` runtime
has no plugin loader and no MCP implementation. It keeps the CLI and Skill paths independent,
and this document does not change the `0.1.0` kernel, CLI, schema, or environment-variable
surface.

The design has two directions and three transport tiers. Host names stay outside kernel
semantics. A component can be absent, crash, or time out without taking down the primary CLI
frame.

## Implementation status (`0.2.x` → `0.3.1`)

The optional `bin/aperture-mcp.mjs` shell, declarative `plugins.mjs` loader, three transport
tiers, pipe/advisor boundaries, loopback approval checks, plugin CLI inspection, the
`todo-watcher` example, and packaging/test coverage were introduced in `0.2.x` and remain
verified in `0.3.1`. Host-specific bridges and automatic installation remain outside this milestone.

## Direction A: external host into the runtime

### L1: generic Skill placeholder

A host starts with a generic `SKILL.md` from `component-manifest-v0`. It uses placeholders such
as `{{PRODUCT_NAME}}`, `{{APERTURE_BIN}}`, `{{SESSION_ID}}`, `{{WORKSPACE_DIR}}`, and
`{{PRIVATE_PATH_PATTERNS}}`. The Skill is useful at document level when the runtime or bridge is
missing. It never assumes a named host and never turns placeholder text into kernel semantics.

### L2: thin non-blocking host bridge

A bridge in `hooks/` is a short-lived process. It translates the host's SessionStart or
PreCompact event into the stable CLI or JSONL hook contract, passes an explicit business and
companion location, and returns control within a bounded timeout. The bridge must fail open for
host lifecycle purposes, report a degraded absence, and avoid blocking the host. The kernel
recognizes event envelopes and scopes, not a concrete host name.

### L3: optional independent `aperture-mcp` shell

A future `aperture-mcp` process may expose only these protocol methods:

- `aperture_start`
- `aperture_check`
- `aperture_open`
- `aperture_ingest`

It is a separate protocol shell around the CLI contracts. A shell crash or a disconnected client
must not affect the CLI or the standalone Skill. The shell cannot add methods by reaching into
kernel internals, and MCP remains optional for hosts that can use the CLI or hooks directly.

## Direction B: runtime into a third-party program

The semantic payload is transport-neutral. A caller supplies:

```json
{
  "business_dir": ".",
  "session_id": "session",
  "since_epoch": 0,
  "budget_ms": 500,
  "scope": "scope:session"
}
```

A provider returns a bounded result with these top-level fields:

```json
{
  "packets": [],
  "proposals": [],
  "provenance": [],
  "cost_ms": 0
}
```

`packets` are read-only observations, `proposals` are advisory outputs, `provenance` identifies
source and integrity evidence, and `cost_ms` is measured wall-clock cost. The semantic contract
is identical across transports. `component-manifest-v0` declares the chosen `transport`.

### Transport tiers

1. **`stdio-oneshot`** is the light tier. One strict JSON line travels on stdout, all logs go to
   stderr, and the process exits after one request. There is no resident process. This fits small
   scripts and hooks.
2. **`stdio-jsonrpc`** is the middle tier. A resident child process speaks JSON-RPC over stdio
   and may keep an index warm. It is compatible with MCP-shaped request/response handling and
   avoids repeated Windows cold-start cost. A local indexer such as `retina` can use this tier
   without becoming a kernel dependency.
3. **`local-http`** covers a local socket or Named Pipe as well as loopback HTTP. It is the heavy
   tier for an already resident service such as Ollama, LM Studio, a local 4B model, or a local
   desktop service. The address is never accepted silently. It must pass an explicit
   `plan -> approve` gate, and an HTTP service is not wrapped in a fake CLI contract.

A manifest example is intentionally declarative:

```json
{
  "schema_version": "component-manifest-v0",
  "transport": {
    "kind": "stdio-oneshot",
    "command": "provider",
    "args": []
  }
}
```

For `local-http`, the manifest records a planned local address and its scope, while the runtime
requires `plan -> approve` before opening it. Credentials, remote addresses, and unrestricted
network access are out of scope.

## Standard slots

### `pipe`

A `pipe` is a read-only observation source. Standard slots are `p0`, `p2`, `p4`, and `px`. A
provider may return packets and provenance only. A crash, timeout, malformed response, or budget
exhaustion becomes an `[ABSENCE] degraded` record with source and reason. It never blocks or
invalidates the primary frame, and it cannot write the companion vault or business directory.

### `advisor`

An `advisor` emits only `hook.proposal` or `nudge` suggestions. Every suggestion passes the
kernel Hard Gate, the `no-net-savings` rule, and the privacy blacklist before it can be shown.
An advisor cannot commit a frame, mutate a policy, write a companion file, or write into a
business directory. The user or host remains responsible for any later action.

## Registration, approval, and zero-pollution uninstall

Registration is a manifest and receipt record under `$APERTURE_HOME/plugins/` or inside the
isolated companion vault. It never writes a registration file into the business repository.
Components with `side_effect: "none"` may be automatically allowed when their declared scope and
transport are safe. `local` and `external` side effects require an explicit
`plan -> approve -> revoke` lifecycle, with the address and scope shown in the plan. Revocation
is terminal for that grant. A later `uninstall --plan` lists plugin manifests, bridge bindings,
and companion records for clean removal without modifying the business directory.

## Failure, privacy, and compatibility rules

- The main CLI and standalone Skill remain usable when every external component is absent.
- Providers receive only the declared scope and bounded budget. They do not receive hidden chain
  of thought, credentials, or private paths rejected by the privacy blacklist.
- Responses are schema-checked before a packet or proposal enters a frame. Unknown fields may be
  retained as provenance but cannot bypass the Hard Gate.
- A provider never gains direct write access through a transport declaration. Writes are separate
  explicit actions and remain subject to policy, approval, and receipts.
- The RFC is a proposed compatibility target for `v0.2+`. Any implementation must add tests and
  update the frozen public contract before claiming support.
