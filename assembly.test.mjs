import assert from "node:assert/strict";
import { test } from "node:test";
import { assemble } from "./assembly.mjs";

test("assembly applies epoch, trust, slot order, budget, and shadow record deterministically", () => {
  const packets = [
    { packet_id: "state-new", slot: "state", content: "current", priority: 0.9, epoch: 3, trust: "ring1_workspace" },
    { packet_id: "tail-conflict", slot: "tail", kind: "counterevidence", content: "conflict", priority: 1, epoch: 3, trust: "ring2_external" },
    { packet_id: "old", slot: "evidence", content: "old", priority: 1, epoch: 2, trust: "ring0_system" },
    { packet_id: "weak", slot: "evidence", content: "weak", priority: 1, epoch: 3, trust: "ring3_untrusted" },
    { packet_id: "duplicate", slot: "evidence", content: "current", priority: 0.1, epoch: 3, trust: "ring1_workspace" },
  ];
  const result = assemble({ packets, epoch: 3, trustMeet: "ring2_external", budgetTokens: 20 });
  assert.deepEqual(result.frame.map((item) => item.packet_id), ["state-new", "tail-conflict"]);
  assert.equal(result.trust_meet, "ring2_external");
  assert.equal(result.shadow, true);
  assert.ok(result.record.excluded.some((item) => item.reason === "revocation_epoch"));
  assert.ok(result.record.excluded.some((item) => item.reason === "trust_below_meet"));
  assert.equal(result.record.record_hash.length, 64);
});
