# RFC 0002 — Watch Lease Autonomous Bookkeeping

Status: experimental
Target: v0.3.x

## Scope

Watch Lease records objective deltas from a business directory and approved external
components in an isolated companion vault. The model declares one lease at session start,
including the safe plugins to observe and its hard exit conditions. The external runtime then
keeps the bookkeeping. The model pays no per-step ingest-hook ceremony and receives no
routine interruption.

## Lease and exits

A lease is stored as watch.lease.json with schema watch-lease-v0. It records the session,
business directory, watcher PID when detached, optional parent PID, plugin IDs, start and
expiry times, idle TTL, interval, status, stop reason, tick count, last delta time, and the
last fingerprint.

The lease exits and records a reason when any condition is met:

1. now >= expires_at, with --ttl defaulting to 30 minutes and a four-hour hard cap.
2. The optional parent_pid no longer exists. ESRCH means absent and EPERM means alive.
3. No file or approved-plugin result changes within --idle-ttl.
4. aperture watch stop marks the lease stopped and waits for the recorded watcher PID to exit
   cooperatively without sending an OS termination signal.

There is no permanent daemon. A detached watcher is a short-lived child bounded by the lease.
Stop never kills by process name and never sends an OS termination signal to a possibly
recycled PID; it only writes the stopped lease and checks whether the recorded PID has exited.

## Two operating modes

Zero-process hook-driven `watch tick` is the cross-host default. Running `watch start` without
`--detached` records an active lease (`mode: "hook"`, `liveness: "hook-driven"`) and performs the
initial sample; later `watch tick` calls run in a single short-lived process suited for host
`PostToolUse` or similar lifecycle hooks and do not depend on host child-process survival policies.

With `--detached`, `watch start` launches one optional short polling child with `spawn`,
`shell: false`, `windowsHide: true`, and `unref`. Detached survival is host-dependent: some agent
harnesses reap child process trees immediately on command exit (e.g. Windows Job Objects) or after
several minutes. When a detached watcher dies early, `watch status` reports `liveness: "stale"` and
a subsequent `watch start` automatically retires the stale lease (`stale-replaced`) instead of
blocking. Both modes share the same lease, privacy blacklist, plugin authorization, and journal.

Each tick fingerprints ordinary files while skipping .git, node_modules, credential-like
paths, .env, and home/.memory. Approved safe plugins are invoked through the existing plugin
loader and privacy gate. A tick appends one small watch-journal.jsonl delta only when changed
files, removed files, or plugin result hashes differ. An unchanged tick performs no journal,
lease, audit, or Git write.

## Truth and confidence balance

Connection structure and factual bookkeeping belong to the external companion runtime. They
do not consume model context as a structural tax, require a ritual on every turn, or create
repeated self-doubt. The runtime states facts plainly when a start or explicit check is
requested. A degraded state keeps local open and check available, so missing optional inputs
do not imply that the local component is unusable.

## Future / Non-v0.3

Future work may model a severed boundary with three explicit causes, absent, pruned, and
severed, together with a scar-folding rule that keeps the fact without repeatedly reopening
the wound. A later event timeline may expose causal timestamps and a light tap when a channel
changes. These directions are not implemented by v0.3 and are not part of this lease schema.
