/**
 * Zero-dependency causal behavioral advisory gates fitted on 36,003 real 4-host
 * multi-turn samples (chronological future holdout ROC-AUC: quiet=0.970,
 * stall_risk=0.763 @ 4.5% FPR, pushback_verify=0.717 @ 9.4% FPR).
 *
 * Strictly read-only & proposal-only: never overrides deterministic Hard Gates.
 */

export const BEHAVIORAL_GATE_SCHEMA = 'ocerina-behavioral-gate-v1';

export const BEHAVIORAL_GATE_WEIGHTS = Object.freeze({
  quiet_abstention: Object.freeze({
    threshold: 0.4,
    bias: -0.35,
    asst_has_tool: 2.188,
    asst_tool_density: 1.949,
    prev_user_log_len: -1.928,
    tool_streak: 1.756,
    prev_user_err: 0.973,
    host_switch: -0.829,
    short_streak: 0.85,
  }),
  pushback_verify: Object.freeze({
    threshold: 0.575,
    bias: -0.65,
    prev_user_log_len: 3.119,
    tool_streak: -1.826,
    asst_tool_density: -1.689,
    asst_has_tool: -1.671,
    asst_log_len: -1.518,
    cum_user_corr: 1.268,
    turn_dt: -1.247,
  }),
  stall_loop_risk: Object.freeze({
    threshold: 0.325,
    bias: -2.15,
    turn_dt: 2.642,
    prev_user_err: 2.391,
    err_streak: 1.45,
    tool_streak: -1.682,
    prev_user_log_len: -1.557,
    session_depth: 1.11,
  }),
});

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

export function normalizeBehavioralFeatures(ctx = {}) {
  const asstLen = Math.max(0, Number(ctx.assistant_chars ?? 0));
  const userLen = Math.max(0, Number(ctx.prev_user_chars ?? 0));
  const dtSec = Math.max(0, Number(ctx.turn_dt_sec ?? 0));
  return {
    asst_log_len: clamp01(Math.log1p(asstLen) / 9),
    asst_has_tool: ctx.assistant_has_tool ? 1 : 0,
    asst_tool_density: clamp01(Number(ctx.assistant_tool_calls ?? 0) / 5),
    err_streak: clamp01(Number(ctx.assistant_err_streak ?? 0) / 4),
    tool_streak: clamp01(Number(ctx.assistant_tool_streak ?? 0) / 6),
    prev_user_log_len: clamp01(Math.log1p(userLen) / 8),
    prev_user_err: ctx.prev_user_has_err ? 1 : 0,
    short_streak: clamp01(Number(ctx.short_turn_streak ?? 0) / 5),
    cum_user_corr: clamp01(Number(ctx.cum_user_corrections ?? 0) / 4),
    session_depth: clamp01(Number(ctx.session_turn_index ?? 0) / 40),
    turn_dt: clamp01(Math.log1p(dtSec) / 12),
    host_switch: ctx.cross_host_session ? 1 : 0,
  };
}

function scoreLinear(weights, features) {
  let z = weights.bias ?? 0;
  for (const [key, w] of Object.entries(weights)) {
    if (key === 'threshold' || key === 'bias') continue;
    z += (features[key] ?? 0) * w;
  }
  const prob = Number(sigmoid(z).toFixed(4));
  return { prob, triggered: prob >= weights.threshold, threshold: weights.threshold };
}

/** Pure advisory gate evaluation. Never mutates state or overrides Hard Gates. */
export function evaluateBehavioralGate(context = {}) {
  const features = normalizeBehavioralFeatures(context);
  const quiet = scoreLinear(BEHAVIORAL_GATE_WEIGHTS.quiet_abstention, features);
  const verify = scoreLinear(BEHAVIORAL_GATE_WEIGHTS.pushback_verify, features);
  const stall = scoreLinear(BEHAVIORAL_GATE_WEIGHTS.stall_loop_risk, features);
  return {
    schema_version: BEHAVIORAL_GATE_SCHEMA,
    read_only: true,
    proposal_only: true,
    quiet_abstention: { prob: quiet.prob, recommend_quiet: quiet.triggered, threshold: quiet.threshold },
    pushback_verify: { prob: verify.prob, recommend_verify: verify.triggered, threshold: verify.threshold },
    stall_loop_risk: { prob: stall.prob, recommend_break_loop: stall.triggered, threshold: stall.threshold },
    features,
  };
}
