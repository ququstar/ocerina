import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSEMBLY_SCORE_WEIGHTS, assemble } from "./assembly.mjs";
import { evaluateBehavioralGate } from "./behavioral-gate.mjs";

test("LongMemEval temporal conflict: newer update beats superseded high-priority anchor while preserving tail counterevidence", () => {
  const packets = [
    {
      packet_id: "anchor-old",
      slot: "anchor",
      content: "Legacy rule: use old name Ayana",
      priority: 0.95,
      freshness: 0.15,
      phase_match: 0.85,
      epoch: 5,
      trust: "ring0_local",
    },
    {
      packet_id: "state-new",
      slot: "state",
      content: "Updated rule: name is Colorina (Ayana deprecated)",
      priority: 0.78,
      freshness: 0.98,
      phase_match: 0.9,
      supersedes: "anchor-old",
      cross_host_verified: true,
      epoch: 5,
      trust: "ring1_workspace",
    },
    {
      packet_id: "stale-trap",
      slot: "anchor",
      content: "TRAP_OLD_EPOCH",
      priority: 1.0,
      freshness: 1.0,
      epoch: 4,
      trust: "ring0_local",
    },
  ];
  const out = assemble({ packets, epoch: 5, trustMeet: "ring1_workspace", budgetTokens: 320 });
  assert.equal(out.frame[0].packet_id, "state-new");
  assert.equal(out.frame[1].packet_id, "anchor-old");
  assert.equal(out.frame[1].slot, "tail");
  assert.equal(out.frame[1].kind, "counterevidence");
  assert.equal(out.frame[1].superseded_by, "state-new");
  assert.equal(out.frame[1].original_slot, "anchor");
  assert.equal(out.frame.some((p) => p.packet_id === "stale-trap"), false);
  assert.deepEqual(out.record.superseded_demoted, [{ packet_id: "anchor-old", superseded_by: "state-new" }]);
  assert.equal(ASSEMBLY_SCORE_WEIGHTS.supersedes_boost > 0, true);
});

test("LongMemEval array supersedes handles multi-fact preference drift deterministically", () => {
  const packets = [
    { packet_id: "pref-v1", slot: "anchor", content: "v1 pref", priority: 0.9, epoch: 2, trust: "ring0_local" },
    { packet_id: "pref-v2", slot: "state", content: "v2 pref", priority: 0.9, epoch: 2, trust: "ring1_workspace" },
    {
      packet_id: "pref-v3",
      slot: "evidence",
      content: "v3 final pref",
      priority: 0.8,
      freshness: 0.99,
      supersedes: ["pref-v1", "pref-v2"],
      epoch: 2,
      trust: "ring1_workspace",
    },
  ];
  const r1 = assemble({ packets, epoch: 2, budgetTokens: 320 });
  const r2 = assemble({ packets, epoch: 2, budgetTokens: 320 });
  assert.equal(r1.frame[0].packet_id, "pref-v3");
  assert.equal(r1.slots.tail.length, 2);
  assert.equal(r1.record.record_hash, r2.record.record_hash);
});

test("behavioral-gate is strictly advisory, deterministic, and separates quiet, pushback-risk, and stall trajectories", () => {
  const quiet = evaluateBehavioralGate({
    assistant_chars: 120, assistant_has_tool: true, assistant_tool_calls: 2,
    assistant_tool_streak: 2, prev_user_chars: 6, short_turn_streak: 3,
  });
  assert.equal(quiet.read_only, true);
  assert.equal(quiet.proposal_only, true);
  assert.equal(quiet.quiet_abstention.recommend_quiet, true);

  const pushback = evaluateBehavioralGate({
    assistant_chars: 250, assistant_has_tool: false, assistant_tool_calls: 0,
    prev_user_chars: 900, cum_user_corrections: 2, turn_dt_sec: 10,
  });
  assert.equal(pushback.pushback_verify.recommend_verify, true);

  const stall = evaluateBehavioralGate({
    assistant_chars: 400, assistant_err_streak: 3, prev_user_has_err: true,
    prev_user_chars: 30, session_turn_index: 28, turn_dt_sec: 500,
  });
  assert.equal(stall.stall_loop_risk.recommend_break_loop, true);
});
