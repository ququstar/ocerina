# FreeHand real-wire evidence

The real FreeHand `hooks.py` runner was exercised against a temporary
`FREEHAND_HOME` and a separate companion root. Its user config registered the
Node adapter for every lifecycle hook with `--companion-root`, so the business
directory came only from the JSON event `cwd`.

## Recorded results

The following calls ran through FreeHand's `run_event` and
`run_status_line_command` implementations.

| Call | Result |
| --- | --- |
| `on_session_start` | `None` |
| `pre_bash` while lease active | `None` |
| `post_bash` | `None` |
| `post_turn` | `None` |
| `status_line` | `oc active (hook-driven)` |
| `on_session_end` | `None` |
| `pre_bash` after session end | `watch-lease-unavailable` |

For the blocked `pre_bash`, a direct FreeHand command capture observed return
code `1`, non-empty JSON stdout, and stderr `watch-lease-unavailable`. This is
the refusal behavior FreeHand surfaces to the caller.

Two consecutive full test runs completed with `82` tests, `82` passes, and
`0` failures each. The targeted reality-layer file completed with `8` passes.
