# FreeHand hook recipe

Ocerina supplies the outer reality layer that a self-edited FreeHand transcript cannot keep
after it is shortened. The recipe maps three FreeHand hooks to the existing Ocerina lease,
drift ledger, and doorplate records.

```text
node hooks/freehand-adapter.mjs session-start --business <dir> --companion <vault>
node hooks/freehand-adapter.mjs pre-bash --command "<bash command>" --business <dir> --companion <vault>
node hooks/freehand-adapter.mjs post-turn --ref <ref> --business <dir> --companion <vault>
node hooks/freehand-adapter.mjs stop --business <dir> --companion <vault>
```

`session-start` ensures a hook-driven watch lease and emits a runtime receipt. `pre-bash`
ticks the existing Ocerina hard gate and returns `allowed: false` when the lease is absent,
stale, or rejected by policy. `post-turn` returns one copyable `oc open <ref>` line when
the doorplate is active. It does not add approvals, prompt rules, automatic summaries, or a
workflow engine.

`--companion` is required and must be disjoint from `--business` for all four commands.
The adapter validates `--ttl` before reusing an active lease and never reads a business
repository's `aperture.policy.json`. `oc` is a short alias for `aperture` (same binary
and flags).

The adapter writes only the existing companion records. The FreeHand transcript remains a
host-owned context surface, while `doorplates.jsonl`, `reality-ledger.jsonl`, and
`runtime-receipts.jsonl` provide replayable evidence outside that transcript.

## Real FreeHand wire

FreeHand sends one JSON object on stdin for each lifecycle hook. Invoke the adapter without a positional hook and set `FREEHAND_HOME` or `APERTURE_COMPANION` to select the companion root. It accepts `on_session_start`, `on_session_end`, `pre_bash`, `post_bash`, `post_turn`, and `status_line`. A rejected `pre_bash` exits nonzero and writes the refusal reason to stderr.

```powershell
'{"event":"status_line","session":"demo","cwd":"C:\\work"}' | node hooks/freehand-adapter.mjs
```
