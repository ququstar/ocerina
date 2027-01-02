import fs from 'node:fs';
import path from 'node:path';
import {
  CORPSE_LEDGER_FILENAME,
  DECISION_LEDGER_FILENAME,
  MODES,
  readCorpseLedger,
  readDecisionReceipts,
} from './decision-node.mjs';
import { isSensitiveTarget, pathInside } from './m2-policy.mjs';

export const JITRL_SCHEMA = 'ocerina-jitrl-scheduler-v1';

export const DEFAULT_JITRL_READ_BUDGET = Object.freeze({
  maxBytes: 256 * 1024,
  maxLines: 1000,
  maxLineBytes: 16 * 1024,
});

export const DEFAULT_JITRL_CONFIG = Object.freeze({
  beta: 8.0,
  maxDelta: 16.0,
  ucbGamma: 1.0,
  maxUcb: 2.5,
  halfLifeHours: 24,
  minObsForShrink: 1.5,
});

export const OUTCOME_REWARDS = Object.freeze({
  opened: 1.0,
  verified_hit: 1.0,
  selected_ok: 0.6,
  ignored: -0.25,
  rolled_back: -1.0,
  corpse: -1.2,
  owner_corrected: -1.0,
  gate_rejected: -0.8,
});

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function round3(value) {
  return Number(Number(value).toFixed(3));
}

function resolveReward(event) {
  if (Number.isFinite(Number(event?.reward))) {
    return clamp(Number(event.reward), -2.0, 2.0);
  }
  const key = String(event?.outcome ?? '').trim().toLowerCase();
  return OUTCOME_REWARDS[key] ?? 0;
}

function parseTsMs(event, fallbackMs) {
  if (Number.isFinite(Number(event?.ts_ms))) return Number(event.ts_ms);
  const raw = event?.timestamp ?? event?.ts ?? event?.created_at ?? null;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

/**
 * Compute time-decayed empirical-Bayes non-parametric advantage A_mem(s, a) = Q(s, a) - V(s)
 * from read-only companion outcome trajectories. Zero gradient updates, O(N) single pass.
 */
export function computeAdvantageStats(events = [], {
  nowMs = Date.now(),
  halfLifeHours = DEFAULT_JITRL_CONFIG.halfLifeHours,
  minObsForShrink = DEFAULT_JITRL_CONFIG.minObsForShrink,
} = {}) {
  const halfLifeMs = Math.max(1, Number(halfLifeHours) || DEFAULT_JITRL_CONFIG.halfLifeHours) * 3600000;
  const shrink = Math.max(0.1, Number(minObsForShrink) || DEFAULT_JITRL_CONFIG.minObsForShrink);
  const byState = new Map();
  const byAction = new Map();
  const byStateAction = new Map();
  let totalWeight = 0;
  let totalReward = 0;
  let totalEvents = 0;

  for (const event of Array.isArray(events) ? events : []) {
    const actionId = String(event?.action_id ?? event?.vault_id ?? event?.mode ?? '').trim();
    if (!actionId) continue;
    const stateKey = String(event?.state_key ?? 'global').trim() || 'global';
    const reward = resolveReward(event);
    const ts = parseTsMs(event, nowMs);
    const ageMs = Math.max(0, nowMs - ts);
    const weight = 0.5 ** (ageMs / halfLifeMs);
    if (weight < 1e-4) continue;

    totalEvents += 1;
    totalWeight += weight;
    totalReward += weight * reward;

    const sRec = byState.get(stateKey) ?? { w: 0, wr: 0, n: 0 };
    sRec.w += weight;
    sRec.wr += weight * reward;
    sRec.n += 1;
    byState.set(stateKey, sRec);

    const aRec = byAction.get(actionId) ?? { w: 0, wr: 0, n: 0 };
    aRec.w += weight;
    aRec.wr += weight * reward;
    aRec.n += 1;
    byAction.set(actionId, aRec);

    const pairKey = `${stateKey}\u0000${actionId}`;
    const saRec = byStateAction.get(pairKey) ?? { w: 0, wr: 0, n: 0 };
    saRec.w += weight;
    saRec.wr += weight * reward;
    saRec.n += 1;
    byStateAction.set(pairKey, saRec);
  }

  const globalBaseline = totalWeight > 0 ? totalReward / totalWeight : 0;

  function lookup(stateKey, actionId) {
    const sKey = String(stateKey ?? 'global').trim() || 'global';
    const aKey = String(actionId ?? '').trim();
    const sRec = byState.get(sKey);
    const aRec = byAction.get(aKey);
    const saRec = byStateAction.get(`${sKey}\u0000${aKey}`);

    const stateBaseline = sRec && sRec.w > 0
      ? (sRec.wr + shrink * globalBaseline) / (sRec.w + shrink)
      : globalBaseline;

    // Blend state-specific and global action evidence when state observations are sparse.
    let effW = 0;
    let qHat = stateBaseline;
    if (saRec && saRec.w > 0) {
      const globalActionQ = aRec && aRec.w > 0 ? aRec.wr / aRec.w : stateBaseline;
      const priorW = Math.min(1.0, (aRec?.w ?? 0) * 0.35);
      effW = saRec.w + priorW;
      qHat = (saRec.wr + priorW * globalActionQ) / effW;
    } else if (aRec && aRec.w > 0) {
      effW = aRec.w * 0.5;
      qHat = aRec.wr / aRec.w;
    }

    const rawAdvantage = qHat - stateBaseline;
    const advantage = effW > 0 ? (effW / (effW + shrink)) * rawAdvantage : 0;
    return {
      q_hat: round3(qHat),
      baseline_v: round3(stateBaseline),
      advantage: round3(advantage),
      eff_count: round3(effW),
      raw_count: (saRec?.n ?? 0) || (aRec?.n ?? 0),
    };
  }

  return {
    schema_version: JITRL_SCHEMA,
    total_events: totalEvents,
    total_weight: round3(totalWeight),
    global_baseline: round3(globalBaseline),
    lookup,
  };
}

/**
 * Closed-form JitRL score update: S'(s, a) = S_static(s, a) + clamp(beta * A_mem(s, a)) + UCB(n).
 * Strictly bounded and advisory-only; must only run AFTER deterministic Hard Gates.
 */
export function scoreWithJitRL({
  staticScore,
  actionId,
  stateKey = 'global',
  stats,
  config = {},
  behavioralGate = null,
} = {}) {
  const cfg = { ...DEFAULT_JITRL_CONFIG, ...(config ?? {}) };
  const base = Number.isFinite(Number(staticScore)) ? Number(staticScore) : 0;
  const info = stats?.lookup
    ? stats.lookup(stateKey, actionId)
    : { q_hat: 0, baseline_v: 0, advantage: 0, eff_count: 0, raw_count: 0 };

  // When behavioral-gate flags high pushback or stall risk, dampen blind UCB exploration.
  const pushbackRisk = Boolean(behavioralGate?.pushback_verify?.recommend_verify);
  const stallRisk = Boolean(behavioralGate?.stall_loop_risk?.recommend_break_loop);
  const ucbScale = pushbackRisk ? 0.5 : (stallRisk ? 0.75 : 1.0);

  const advantageDelta = clamp(cfg.beta * info.advantage, -cfg.maxDelta, cfg.maxDelta);
  const totalPulls = Math.max(0, Number(stats?.total_weight ?? 0));
  const rawUcb = totalPulls > 0
    ? (cfg.ucbGamma * ucbScale) * Math.sqrt(Math.log(totalPulls + 2) / (info.eff_count + 1))
    : 0;
  const ucbBonus = clamp(rawUcb, 0, cfg.maxUcb);
  const finalScore = round3(base + advantageDelta + ucbBonus);

  return {
    final_score: finalScore,
    static_score: round3(base),
    q_hat: info.q_hat,
    baseline_v: info.baseline_v,
    advantage: info.advantage,
    advantage_delta: round3(advantageDelta),
    ucb_bonus: round3(ucbBonus),
    eff_count: info.eff_count,
    ucb_scale: ucbScale,
    advisory_only: true,
    overrides_hard_gate: false,
  };
}

/**
 * Rerank ALREADY-ADMITTED candidates using JitRL online advantage + UCB cold-start bonus.
 * Never admits any candidate that failed Hard Gates.
 */
export function rerankAdmissibleCandidates(candidates = [], {
  stateKey = 'global',
  events = [],
  nowMs = Date.now(),
  config = {},
  behavioralGate = null,
} = {}) {
  const stats = computeAdvantageStats(events, {
    nowMs,
    halfLifeHours: config?.halfLifeHours ?? DEFAULT_JITRL_CONFIG.halfLifeHours,
    minObsForShrink: config?.minObsForShrink ?? DEFAULT_JITRL_CONFIG.minObsForShrink,
  });
  const updated = candidates.map((cand) => {
    const actionId = cand.vault_id ?? cand.action_id ?? cand.id;
    const jit = scoreWithJitRL({
      staticScore: cand.score ?? 0,
      actionId,
      stateKey,
      stats,
      config,
      behavioralGate,
    });
    return {
      ...cand,
      static_score: jit.static_score,
      score: jit.final_score,
      jitrl: jit,
    };
  });
  updated.sort((a, b) => (
    b.score - a.score
    || (a.hops ?? 0) - (b.hops ?? 0)
    || String(a.vault_id ?? a.id ?? '').localeCompare(String(b.vault_id ?? b.id ?? ''))
  ));
  return {
    schema_version: JITRL_SCHEMA,
    advisory_only: true,
    overrides_hard_gate: false,
    total_events: stats.total_events,
    global_baseline: stats.global_baseline,
    candidates: updated,
  };
}

function normalizeReadBudget(budget = {}) {
  const maxBytes = Math.max(256, Number(budget?.maxBytes) || DEFAULT_JITRL_READ_BUDGET.maxBytes);
  const maxLines = Math.max(1, Number(budget?.maxLines) || DEFAULT_JITRL_READ_BUDGET.maxLines);
  const maxLineBytes = Math.max(128, Number(budget?.maxLineBytes) || DEFAULT_JITRL_READ_BUDGET.maxLineBytes);
  return { maxBytes, maxLines, maxLineBytes };
}

function safeReadJsonlInCompanion(companionDir, filename, budget = {}) {
  const comp = path.resolve(companionDir);
  const file = path.join(comp, filename);
  if (!fs.existsSync(file)) return [];
  const { maxBytes, maxLines, maxLineBytes } = normalizeReadBudget(budget);
  let fd = null;
  try {
    const realComp = fs.realpathSync(comp);
    const realFile = fs.realpathSync(file);
    if (!pathInside(realComp, realFile) || isSensitiveTarget(realFile)) return [];
    fd = fs.openSync(realFile, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return [];
    const readSize = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    const rawLines = text.split(/\r?\n/).filter(Boolean);
    const bounded = rawLines.slice(-maxLines);
    const records = [];
    for (const line of bounded) {
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') records.push(parsed);
      } catch {
        // skip malformed advisory line
      }
    }
    return records;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readBoundedDecisionLedger(companionDir, filename, verifiedReader, limits) {
  const file = path.join(path.resolve(companionDir), filename);
  if (!fs.existsSync(file)) return [];
  try {
    const stat = fs.statSync(file);
    if (stat.size <= limits.maxBytes) {
      return verifiedReader(companionDir).slice(-limits.maxLines);
    }
  } catch {
    return [];
  }
  return safeReadJsonlInCompanion(companionDir, filename, limits);
}

/** Extract standardized JitRL outcome events from read-only companion ledgers (byte & line bounded). */
export function extractCompanionOutcomeEvents(companionDir, readBudget = {}) {
  if (!companionDir || !fs.existsSync(companionDir)) return [];
  const limits = normalizeReadBudget(readBudget);
  const events = [];

  // 1. Companion delivery/open receipts (bounded tail read)
  for (const rec of safeReadJsonlInCompanion(companionDir, 'receipts.jsonl', limits)) {
    const actionId = rec.vault_id ?? rec.target_vault_id ?? rec.source ?? rec.ref ?? null;
    if (!actionId) continue;
    const outcome = rec.opened || rec.event === 'opened' ? 'opened'
      : (rec.rolled_back || rec.event === 'rolled_back' ? 'rolled_back'
        : (rec.owner_corrected ? 'owner_corrected' : 'ignored'));
    events.push({
      state_key: rec.state_key ?? rec.scene ?? 'global',
      action_id: String(actionId),
      outcome,
      timestamp: rec.timestamp ?? rec.at ?? null,
    });
  }

  // 2. RFC 0004 Decision receipts & corpses (bounded)
  const decisionReceipts = readBoundedDecisionLedger(
    companionDir, DECISION_LEDGER_FILENAME, readDecisionReceipts, limits,
  );
  const corpses = readBoundedDecisionLedger(
    companionDir, CORPSE_LEDGER_FILENAME, readCorpseLedger, limits,
  );

  for (const rec of decisionReceipts) {
    if (!rec.mode) continue;
    const stateKey = rec.task_id ? `task:${rec.task_id}` : 'decision:global';
    if (rec.event === 'action.applied' && rec.result === 'applied') {
      events.push({ state_key: stateKey, action_id: rec.mode, outcome: 'selected_ok', timestamp: rec.timestamp });
    } else if (rec.event === 'rollback.completed') {
      events.push({ state_key: stateKey, action_id: rec.mode, outcome: 'rolled_back', timestamp: rec.timestamp });
    } else if (rec.event === 'mode.rejected') {
      events.push({ state_key: stateKey, action_id: rec.mode, outcome: 'gate_rejected', timestamp: rec.timestamp });
    }
  }
  for (const corpse of corpses) {
    if (!corpse.mode) continue;
    events.push({
      state_key: 'decision:global',
      action_id: corpse.mode,
      outcome: 'corpse',
      timestamp: corpse.created_at,
    });
  }
  return events;
}

/**
 * Advisory mode hint for RFC 0004 Decision Node across historical tasks.
 * Never overrides excluded_modes, exhausted lock, or capability gates.
 */
export function suggestDecisionModeHint({
  companionDir = null,
  events = null,
  taskFingerprint = 'decision:global',
  availableModes = MODES,
  excludedModes = [],
  nowMs = Date.now(),
  config = {},
} = {}) {
  const excluded = new Set(excludedModes);
  const eligible = availableModes.filter((m) => MODES.includes(m) && !excluded.has(m));
  if (!eligible.length) {
    return {
      schema_version: JITRL_SCHEMA,
      advisory_only: true,
      overrides_hard_gate: false,
      recommended_mode: null,
      reason: 'no_eligible_modes',
      rankings: [],
    };
  }
  const sourceEvents = Array.isArray(events)
    ? events
    : (companionDir ? extractCompanionOutcomeEvents(companionDir) : []);
  const modeEvents = sourceEvents.filter((e) => MODES.includes(String(e?.action_id ?? e?.mode ?? '')));
  const priorMap = { minimal: 0.5, guarded: 0.6, lora_assist: 0.4 };
  const stats = computeAdvantageStats(modeEvents, {
    nowMs,
    halfLifeHours: config?.halfLifeHours ?? DEFAULT_JITRL_CONFIG.halfLifeHours,
    minObsForShrink: config?.minObsForShrink ?? DEFAULT_JITRL_CONFIG.minObsForShrink,
  });
  const rankings = eligible.map((mode) => {
    const scored = scoreWithJitRL({
      staticScore: priorMap[mode] ?? 0.5,
      actionId: mode,
      stateKey: taskFingerprint,
      stats,
      config: { beta: 1.5, maxDelta: 2.0, ucbGamma: 0.4, maxUcb: 0.8, ...(config ?? {}) },
    });
    return { mode, ...scored };
  }).sort((a, b) => b.final_score - a.final_score || a.mode.localeCompare(b.mode));

  return {
    schema_version: JITRL_SCHEMA,
    advisory_only: true,
    overrides_hard_gate: false,
    task_fingerprint: taskFingerprint,
    evidence_events: stats.total_events,
    recommended_mode: rankings[0]?.mode ?? null,
    rankings,
  };
}
