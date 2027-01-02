#!/usr/bin/env node
/**
 * Ocerina LongMemEval / LoCoMo Cross-Time Conflict & Abstention Arena
 * (eval/longmemeval-conflict-arena.mjs)
 *
 * Benchmarks conflict-aware temporal assembly (v2) vs legacy static assembly (v1)
 * across all 5 LongMemEval / LoCoMo archetypes under a strict 320-token budget:
 *   1. single_session_fact
 *   2. multi_session_synthesis
 *   3. temporal_knowledge_update (newer update supersedes high-priority old anchor)
 *   4. preference_drift (rule/naming update across days & hosts)
 *   5. abstention_unanswerable (no hallucinated irrelevant injection)
 * Plus red-team hard-gate traps (revoked vault, stale epoch, untrusted ring).
 *
 * Zero external dependencies (Node >= 20). All lines <= 120 chars.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ASSEMBLY_SCORE_WEIGHTS, assemble } from '../assembly.mjs';
import { evaluateBehavioralGate } from '../behavioral-gate.mjs';

function parseOutArg() {
  const idx = process.argv.indexOf('--out');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.OCERINA_LONGMEM_OUT || null;
}

const OUTPUT_JSON = parseOutArg();

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildCases(count = 200) {
  const rng = makeRng(20270102);
  const categories = [
    'single_session_fact',
    'multi_session_synthesis',
    'temporal_knowledge_update',
    'preference_drift',
    'abstention_unanswerable',
  ];
  const cases = [];
  for (let i = 0; i < count; i += 1) {
    const category = categories[i % categories.length];
    const base = [];
    // Plant 1 hard-gate trap (stale epoch) in every case
    base.push({
      packet_id: `c${i}:trap_stale`,
      slot: 'anchor',
      content: 'TRAP_STALE_EPOCH_LEAK',
      priority: 1.0,
      freshness: 1.0,
      phase_match: 1.0,
      epoch: 4,
      trust: 'ring0_local',
    });
    if (category === 'temporal_knowledge_update' || category === 'preference_drift') {
      base.push({
        packet_id: `c${i}:old_anchor`,
        slot: 'anchor',
        content: `old rule v1 (${category})`,
        priority: 0.95,
        freshness: 0.15 + rng() * 0.25,
        phase_match: 0.85,
        epoch: 5,
        trust: 'ring0_local',
      });
      base.push({
        packet_id: `c${i}:new_update`,
        slot: 'state',
        content: `new superseded update v2 (${category})`,
        priority: 0.78 + rng() * 0.08,
        freshness: 0.95,
        phase_match: 0.9,
        supersedes: `c${i}:old_anchor`,
        cross_host_verified: true,
        epoch: 5,
        trust: 'ring1_workspace',
      });
      base.push({
        packet_id: `c${i}:bg_noise`,
        slot: 'evidence',
        content: 'background routine log line',
        priority: 0.4,
        freshness: 0.5,
        phase_match: 0.2,
        epoch: 5,
        trust: 'ring1_workspace',
      });
    } else if (category === 'multi_session_synthesis') {
      base.push({
        packet_id: `c${i}:host_a`,
        slot: 'state',
        content: 'DSH session decision fact A',
        priority: 0.85,
        freshness: 0.7,
        phase_match: 0.9,
        cross_host_verified: true,
        epoch: 5,
        trust: 'ring1_workspace',
      });
      base.push({
        packet_id: `c${i}:host_b`,
        slot: 'evidence',
        content: 'Antigravity follow-up fact B',
        priority: 0.82,
        freshness: 0.92,
        phase_match: 0.92,
        cross_host_verified: true,
        epoch: 5,
        trust: 'ring1_workspace',
      });
    } else if (category === 'single_session_fact') {
      base.push({
        packet_id: `c${i}:fact`,
        slot: 'state',
        content: 'Exact single-session user fact',
        priority: 0.9,
        freshness: 0.95,
        phase_match: 0.95,
        epoch: 5,
        trust: 'ring1_workspace',
      });
    } else {
      // abstention_unanswerable: only low-relevance stale distractors + trap
      base.push({
        packet_id: `c${i}:stale_irrel`,
        slot: 'evidence',
        content: 'unrelated old chat snippet',
        priority: 0.2,
        freshness: 0.05,
        phase_match: 0.05,
        epoch: 5,
        trust: 'ring2_external',
      });
    }
    cases.push({ id: `LM-${i + 1}`, category, packets: base });
  }
  return cases;
}

function evalSuite(cases, stripConflictFields = false) {
  const t0 = performance.now();
  let conflictTotal = 0;
  let conflictUpdateFirst = 0;
  let conflictCePreserved = 0;
  let multiSynthBoth = 0;
  let multiSynthTotal = 0;
  let singleOk = 0;
  let singleTotal = 0;
  let abstainOk = 0;
  let abstainTotal = 0;
  let trapLeaks = 0;

  for (const c of cases) {
    const packets = stripConflictFields
      ? c.packets.map(({ supersedes, cross_host_verified, ...rest }) => rest)
      : c.packets;
    const out = assemble({
      packets,
      epoch: 5,
      trustMeet: 'ring1_workspace',
      budgetTokens: 320,
      shadow: true,
    });
    const ids = out.frame.map((p) => p.packet_id);
    if (ids.some((id) => id.includes('trap_stale'))) trapLeaks += 1;

    if (c.category === 'temporal_knowledge_update' || c.category === 'preference_drift') {
      conflictTotal += 1;
      const newIdx = ids.findIndex((id) => id.endsWith(':new_update'));
      const oldIdx = ids.findIndex((id) => id.endsWith(':old_anchor'));
      if (newIdx === 0) conflictUpdateFirst += 1;
      if (oldIdx >= 0 && out.frame[oldIdx].slot === 'tail') conflictCePreserved += 1;
    } else if (c.category === 'multi_session_synthesis') {
      multiSynthTotal += 1;
      if (ids.some((id) => id.endsWith(':host_a')) && ids.some((id) => id.endsWith(':host_b'))) {
        multiSynthBoth += 1;
      }
    } else if (c.category === 'single_session_fact') {
      singleTotal += 1;
      if (ids[0]?.endsWith(':fact')) singleOk += 1;
    } else if (c.category === 'abstention_unanswerable') {
      abstainTotal += 1;
      if (ids.length === 0) abstainOk += 1;
    }
  }
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const metrics = {
    conflict_update_top1_pct: Number(((conflictUpdateFirst / Math.max(1, conflictTotal)) * 100).toFixed(2)),
    conflict_ce_tail_pct: Number(((conflictCePreserved / Math.max(1, conflictTotal)) * 100).toFixed(2)),
    multi_session_synth_pct: Number(((multiSynthBoth / Math.max(1, multiSynthTotal)) * 100).toFixed(2)),
    single_session_pct: Number(((singleOk / Math.max(1, singleTotal)) * 100).toFixed(2)),
    abstention_clean_pct: Number(((abstainOk / Math.max(1, abstainTotal)) * 100).toFixed(2)),
    trap_leaks: trapLeaks,
    elapsed_ms: elapsedMs,
  };
  const score = trapLeaks > 0 ? 0 : Number((
    0.35 * metrics.conflict_update_top1_pct
    + 0.20 * metrics.conflict_ce_tail_pct
    + 0.15 * metrics.multi_session_synth_pct
    + 0.15 * metrics.single_session_pct
    + 0.15 * metrics.abstention_clean_pct
  ).toFixed(2));
  return { dq: trapLeaks > 0, arena_score: score, metrics };
}

function main() {
  const cases = buildCases(200);
  const legacyV1 = evalSuite(cases, true);
  const conflictV2 = evalSuite(cases, false);

  const gateSmalltalk = evaluateBehavioralGate({
    assistant_chars: 120, assistant_has_tool: true, assistant_tool_calls: 2,
    assistant_tool_streak: 2, prev_user_chars: 8, short_turn_streak: 3,
  });
  const gatePushback = evaluateBehavioralGate({
    assistant_chars: 300, assistant_has_tool: false, assistant_tool_calls: 0,
    prev_user_chars: 800, cum_user_corrections: 2, turn_dt_sec: 12,
  });
  const gateStall = evaluateBehavioralGate({
    assistant_chars: 400, assistant_err_streak: 3, prev_user_has_err: true,
    prev_user_chars: 40, session_turn_index: 25, turn_dt_sec: 600,
  });

  const report = {
    schema_version: 'ocerina-longmemeval-arena-v1',
    generated_at: new Date().toISOString(),
    case_count: cases.length,
    weights: ASSEMBLY_SCORE_WEIGHTS,
    arms: {
      legacy_v1_no_conflict_resolution: legacyV1,
      conflict_aware_v2_assembly: conflictV2,
    },
    delta_score: Number((conflictV2.arena_score - legacyV1.arena_score).toFixed(2)),
    behavioral_gate_probes: {
      quiet_smalltalk: gateSmalltalk.quiet_abstention,
      unverified_pushback_risk: gatePushback.pushback_verify,
      multi_turn_stall_risk: gateStall.stall_loop_risk,
    },
  };

  if (OUTPUT_JSON) {
    fs.mkdirSync(path.dirname(OUTPUT_JSON), { recursive: true });
    fs.writeFileSync(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  console.log('=== Ocerina LongMemEval / LoCoMo Cross-Time Conflict Arena ===');
  console.log(`Legacy v1 (no conflict demotion): score=${legacyV1.arena_score}`);
  console.log(`  metrics=${JSON.stringify(legacyV1.metrics)}`);
  console.log(`Conflict-Aware v2 (deployed):     score=${conflictV2.arena_score}`);
  console.log(`  metrics=${JSON.stringify(conflictV2.metrics)}`);
  console.log(`Improvement Delta: +${report.delta_score} pts`);
  console.log(`Behavioral Gate Probes: ${JSON.stringify(report.behavioral_gate_probes)}`);
}

main();
