---
name: intent-translator
description: >
  Optional, side-effect-free pre-action component for {{PRODUCT_NAME}}. It turns a
  short human request into a one-line proposal when the agent has declared an action
  that could write to disk, change configuration, publish externally, or install.
---

# {{PRODUCT_NAME}} Human Intent Translator

This is a standalone optional component. It does not require the runtime core, does not
read private paths, and never performs an action. It emits one `hook.proposal` record when
the request leaves a material ambiguity.

## Inputs

Use only the most recent human message, the current session constraint set, and the
agent-declared `{{ACTION_CLASS}}`. The component must not guess the action class. Trigger
only for a short request and an action class with an irreversible, externally visible, or
resource-intensive effect.

## Three dimensions

Check exactly these dimensions:

1. `deliverable` is a plan or a real change.
2. `target` is a reusable template or a named project / host instance.
3. `mode` is a simulation or a real run.

When all three dimensions are already explicit, emit nothing. When one or more are
unclear, emit a single line no longer than 40 characters with numbered choices. Use an
established session default when evidence already fixes it. Never choose for the human and
never block the action if no answer arrives. The declared default is recorded with the
proposal.

Example shape, with host-supplied values kept as placeholders:

```text
意图转译: ①方案 ②改盘 | 默认②? [跳过: translator --mute]
```

## `hook.proposal` contract

The proposal payload contains the session id `{{SESSION_ID}}`, the declared action class,
the three dimension states, the one-line prompt, and a deterministic idempotency key. It
contains no file content, credentials, private paths, or executable command. A human reply
closes the proposal. Two repeated skips lower the trigger to disk writes and external
publishes for the rest of the session.

## Silence and degradation

- `--mute session` or an equivalent host control suppresses future proposals for the
  session and records the mute as a proposal receipt.
- Reads, local scratch work, and fully specified requests stay silent.
- If session state or the action declaration is unavailable, stay silent.
- If the host cannot load this component, report that the optional translator is absent.

The component has `requires_core: false` and `side_effect: none`. It never changes epoch,
gate decisions, projections, or business files.
