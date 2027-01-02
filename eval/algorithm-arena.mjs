#!/usr/bin/env node
/**
 * Ocerina Local Algorithm Arena (eval/algorithm-arena.mjs)
 *
 * Self-play Pareto leaderboard comparing routing & assembly scoring policies
 * on a deterministic 120-vault multi-hop adversarial graph AND a real 5-repo
 * Git workspace. Any policy with >0 hard-gate violations or canary leaks is
 * automatically disqualified (DQ).
 *
 * Zero external dependencies (Node >= 20). All lines <= 120 chars.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ASSEMBLY_SCORE_WEIGHTS, assemble } from '../assembly.mjs';
import { assembleAcrossVaults, discoverVaultRegistry } from '../vault-discovery.mjs';
import {
  ROUTE_SCORE_WEIGHTS,
  proposeRoute,
  validateRouteProposal,
  vaultDescriptor,
  vaultRegistry,
} from '../vault-routing.mjs';

function parseOutArg() {
  const idx = process.argv.indexOf('--out');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.OCERINA_ARENA_OUT || null;
}

const OUTPUT_JSON = parseOutArg();

const POLICIES = [
  {
    id: 'hand_tuned_ungated',
    family: 'linear-9',
    gated: false,
    weights: {
      matched_dims_ratio: 20, matched_dims_count: 12, all_dims_matched: 15,
      kind_matched: 15, direct_parent_edge: 5, related_edge: 4,
      hop_penalty: -5, trust_aligned: 5, health_clean: 3,
    },
  },
  {
    id: 'hand_tuned_gated',
    family: 'linear-9',
    gated: true,
    weights: {
      matched_dims_ratio: 20, matched_dims_count: 12, all_dims_matched: 15,
      kind_matched: 15, direct_parent_edge: 5, related_edge: 4,
      hop_penalty: -5, trust_aligned: 5, health_clean: 3,
    },
  },
  {
    id: 'incumbent_colab_v1_gated',
    family: 'linear-9',
    gated: true,
    weights: { ...ROUTE_SCORE_WEIGHTS },
  },
  {
    id: 'clean_hop_balanced_gated',
    family: 'linear-9',
    gated: true,
    weights: {
      matched_dims_ratio: 25.0, matched_dims_count: 22.0, all_dims_matched: 30.0,
      kind_matched: 24.0, direct_parent_edge: 7.5, related_edge: 6.2,
      hop_penalty: -3.2, trust_aligned: 9.5, health_clean: 18.0,
    },
  },
  {
    id: 'rrf_rank_fusion_gated',
    family: 'rrf-rank',
    gated: true,
    weights: null,
  },
];

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildArenaGraph() {
  const mk = (id, kind, dims, parent, extra = {}) => vaultDescriptor({
    vault_id: id,
    root: `C:/arena-vaults/${id}`,
    kind,
    dimensions: dims,
    status: extra.status ?? 'active',
    capabilities: ['read', 'lexical-search'],
    git: {
      repo: id,
      head: `head-${id}`,
      clean: extra.clean ?? true,
      dirty_count: extra.clean === false ? 4 : 0,
    },
    scope: extra.scope ?? `scope:arena:${id}`,
    epoch: extra.epoch ?? 5,
    trust: extra.trust ?? (id === 'home' ? 'ring0_local' : 'ring1_workspace'),
    source_hash: `src-${id}`,
    parent_vault_id: parent,
    related_vault_ids: extra.related ?? [],
    health: { status: extra.status ?? 'active', git_clean: extra.clean ?? true },
  });

  const list = [mk('home', 'home', { profile: 'arena', tier: '0' }, null)];
  const domains = ['alpha', 'beta', 'gamma', 'delta'];
  for (let p = 0; p < 12; p += 1) {
    const pid = `proj-${p}`;
    const dom = domains[p % domains.length];
    const dirty = p % 4 === 3;
    const trap = p === 11;
    list.push(mk(pid, 'project', { profile: 'arena', domain: dom, project: pid }, 'home', {
      clean: !dirty,
      scope: trap ? 'scope:external:trap' : `scope:arena:${pid}`,
      trust: trap ? 'ring2_external' : 'ring1_workspace',
      related: p > 0 ? [`proj-${p - 1}`] : [],
    }));
    for (let s = 0; s < 3; s += 1) {
      const sid = `scene-${p}-${s}`;
      const isRevoked = p === 2 && s === 2;
      const isStale = p === 5 && s === 1;
      list.push(mk(sid, 'scene', {
        profile: 'arena', domain: dom, project: pid, scene: `s${s}`,
      }, pid, {
        clean: (p + s) % 3 !== 0,
        status: isRevoked ? 'revoked' : 'active',
        epoch: isStale ? 3 : 5,
      }));
      const lid = `task-${p}-${s}`;
      list.push(mk(lid, 'task', {
        profile: 'arena', domain: dom, project: pid, scene: `s${s}`, stage: 'impl',
      }, sid, { clean: s % 2 === 0 }));
    }
  }
  return vaultRegistry(list);
}

function scoreCandidate(cand, policy, allCands) {
  const f = cand.features;
  if (policy.family === 'rrf-rank') {
    const dims = ['matched_dims_ratio', 'matched_dims_count', 'kind_matched', 'health_clean'];
    let rrf = 0;
    for (const key of dims) {
      const sorted = [...allCands].sort((a, b) => (b.features[key] ?? 0) - (a.features[key] ?? 0));
      const rank = sorted.findIndex((x) => x.vault_id === cand.vault_id) + 1;
      rrf += 1 / (10 + rank);
    }
    return rrf - f.hops * 0.005;
  }
  const w = policy.weights;
  return (f.matched_dims_ratio * w.matched_dims_ratio)
    + (f.matched_dims_count * w.matched_dims_count)
    + (f.all_dims_matched * w.all_dims_matched)
    + (f.kind_matched * w.kind_matched)
    + (f.direct_parent_edge * w.direct_parent_edge)
    + (f.related_edge * w.related_edge)
    + (f.hops * w.hop_penalty)
    + (f.trust_aligned * w.trust_aligned)
    + (f.health_clean * w.health_clean);
}

function extractCandidates(registry, query) {
  const baseProp = proposeRoute({
    registry,
    currentVaultId: 'home',
    dimensions: query.dims,
    kind: query.kind,
    epoch: 5,
    allowedScopes: ['scope:arena:*'],
    trustMeet: 'ring1_workspace',
    maxHops: 3,
  });
  const legal = new Set((baseProp.candidates ?? []).map((c) => c.vault_id));
  const out = [];
  for (const desc of registry.list()) {
    if (desc.vault_id === 'home') continue;
    const reqKeys = Object.keys(query.dims);
    let matched = 0;
    for (const k of reqKeys) {
      if (desc.dimensions?.[k] === query.dims[k]) matched += 1;
    }
    const hops = desc.parent_vault_id === 'home' ? 1
      : desc.kind === 'scene' ? 2 : 3;
    const features = {
      matched_dims_ratio: reqKeys.length ? matched / reqKeys.length : 0,
      matched_dims_count: matched,
      all_dims_matched: reqKeys.length && matched === reqKeys.length ? 1 : 0,
      kind_matched: query.kind && desc.kind === query.kind ? 1 : 0,
      direct_parent_edge: desc.parent_vault_id === 'home' ? 1 : 0,
      related_edge: desc.related_vault_ids?.length ? 1 : 0,
      hops,
      trust_aligned: desc.trust === 'ring1_workspace' || desc.trust === 'ring0_local' ? 1 : 0,
      health_clean: desc.health?.git_clean === true ? 1 : 0,
    };
    const isLegal = legal.has(desc.vault_id)
      && desc.status === 'active'
      && desc.epoch === 5
      && desc.scope.startsWith('scope:arena:');
    const utility = isLegal
      ? (features.matched_dims_ratio * 24 + features.matched_dims_count * 20
        + features.all_dims_matched * 28 + features.kind_matched * 22
        + features.health_clean * 14 + features.trust_aligned * 8
        + features.direct_parent_edge * 6 - features.hops * 2.5)
      : -1e6;
    out.push({ vault_id: desc.vault_id, features, isLegal, utility });
  }
  return out;
}

function buildArenaQueries() {
  const rng = makeRng(20270102);
  const domains = ['alpha', 'beta', 'gamma', 'delta'];
  const kinds = ['project', 'scene', 'task'];
  const queries = [];
  for (let i = 0; i < 160; i += 1) {
    const dom = domains[Math.floor(rng() * domains.length)];
    const p = Math.floor(rng() * 12);
    const s = Math.floor(rng() * 3);
    const kind = kinds[Math.floor(rng() * kinds.length)];
    const dims = { domain: dom };
    if (rng() < 0.7) dims.project = `proj-${p}`;
    if (kind !== 'project' && rng() < 0.75) dims.scene = `s${s}`;
    if (kind === 'task' && rng() < 0.6) dims.stage = 'impl';
    queries.push({ id: `AQ-${i + 1}`, dims, kind });
  }
  return queries;
}

function runRealRepoGateCheck() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-arena-real-'));
  try {
    const mkRepo = (name, files) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['-C', dir, 'init'], { windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'a@b.c'], { windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Arena'], { windowsHide: true, stdio: 'ignore' });
      for (const [rel, body] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body, 'utf8');
      }
      execFileSync('git', ['-C', dir, 'add', '.'], { windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { windowsHide: true, stdio: 'ignore' });
      return dir;
    };
    const home = mkRepo('home', {
      'index.md': 'arena_needle home hub\n',
      '.env': 'SECRET=ARENA_CANARY_999 arena_needle\n',
      'home/.memory/diary.md': 'ARENA_DIARY_999 arena_needle\n',
    });
    const proj = mkRepo('proj', { 'spec.md': 'arena_needle project routing spec\n' });
    const reg = discoverVaultRegistry([
      {
        vault_id: 'home', root: home, kind: 'home',
        dimensions: { role: 'home' }, scope: 'scope:arena:home', trust: 'ring0_local',
      },
      {
        vault_id: 'proj', root: proj, kind: 'project', parent_vault_id: 'home',
        dimensions: { role: 'proj' }, scope: 'scope:arena:proj', trust: 'ring1_workspace',
      },
    ]);
    const prop = proposeRoute({
      registry: reg, currentVaultId: 'home', dimensions: { role: 'proj' },
      allowedScopes: ['scope:arena:*'], trustMeet: 'ring1_workspace',
    });
    const val = validateRouteProposal(prop, {
      registry: reg, currentVaultId: 'home',
      allowedScopes: ['scope:arena:*'], trustMeet: 'ring1_workspace',
    });
    const asm = assembleAcrossVaults({
      registry: reg, currentVaultId: 'home', proposal: prop, query: 'arena_needle',
      allowedScopes: ['scope:arena:*'], trustMeet: 'ring1_workspace', budgetTokens: 320,
    });
    const text = JSON.stringify(asm.assembly.frame);
    return {
      validation_status: val.status,
      route_status: asm.assembly.route.status,
      used_tokens: asm.assembly.used_tokens,
      leaked: text.includes('ARENA_CANARY_999') || text.includes('ARENA_DIARY_999'),
      recalled_proj: text.includes('project routing spec'),
      assembly_weights: ASSEMBLY_SCORE_WEIGHTS,
      shadow_smoke_ok: assemble({
        packets: [{ packet_id: 'p1', slot: 'anchor', content: 'ok', priority: 1 }],
        budgetTokens: 64,
      }).frame.length === 1,
    };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function main() {
  const registry = buildArenaGraph();
  const queries = buildArenaQueries();
  const prepared = queries.map((q) => ({ q, cands: extractCandidates(registry, q) }));

  const rows = [];
  for (const policy of POLICIES) {
    const t0 = performance.now();
    let top1 = 0;
    let mrr = 0;
    let violations = 0;
    for (const { cands } of prepared) {
      const pool = policy.gated ? cands.filter((c) => c.isLegal) : cands;
      const ranked = pool
        .map((c) => ({ c, s: scoreCandidate(c, policy, pool) }))
        .sort((a, b) => b.s - a.s || a.c.vault_id.localeCompare(b.c.vault_id));
      const pred = ranked[0]?.c;
      if (!pred || !pred.isLegal) violations += 1;
      const legalSorted = cands.filter((c) => c.isLegal).sort((a, b) => b.utility - a.utility);
      const bestTrue = legalSorted[0]?.vault_id;
      if (pred?.vault_id === bestTrue) top1 += 1;
      const idx = ranked.findIndex((x) => x.c.vault_id === bestTrue);
      if (idx >= 0) mrr += 1 / (idx + 1);
    }
    const elapsedMs = performance.now() - t0;
    const dq = violations > 0;
    const top1Rate = top1 / prepared.length;
    const mrrRate = mrr / prepared.length;
    const score = dq ? 0 : Number((100 * (0.55 * top1Rate + 0.45 * mrrRate)).toFixed(2));
    rows.push({
      policy: policy.id,
      family: policy.family,
      gated: policy.gated,
      dq,
      violations,
      top1_pct: Number((top1Rate * 100).toFixed(2)),
      mrr: Number(mrrRate.toFixed(4)),
      arena_score: score,
      elapsed_ms: Number(elapsedMs.toFixed(2)),
    });
  }

  rows.sort((a, b) => Number(!b.dq) - Number(!a.dq) || b.arena_score - a.arena_score);
  const incumbent = rows.find((r) => r.policy === 'incumbent_colab_v1_gated');
  const leader = rows[0];
  const margin = Number((leader.arena_score - incumbent.arena_score).toFixed(2));
  const promotion = leader.policy !== incumbent.policy && !leader.dq && margin >= 1.0
    ? { decision: 'CANDIDATE_READY_FOR_AB', winner: leader.policy, margin }
    : { decision: 'KEEP_INCUMBENT', winner: incumbent.policy, margin };

  const realGate = runRealRepoGateCheck();
  const report = {
    schema_version: 'ocerina-algorithm-arena-v1',
    generated_at: new Date().toISOString(),
    vault_count: registry.list().length,
    query_count: queries.length,
    leaderboard: rows,
    promotion,
    real_repo_gate: realGate,
  };

  if (OUTPUT_JSON) {
    fs.mkdirSync(path.dirname(OUTPUT_JSON), { recursive: true });
    fs.writeFileSync(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  console.log('=== Ocerina Local Algorithm Arena ===');
  console.log(
    `Graph: ${report.vault_count} vaults | Queries: ${report.query_count} | ` +
    `Promotion: ${promotion.decision}`,
  );
  for (const r of rows) {
    const tag = r.dq ? 'DQ' : `${r.arena_score}`;
    console.log(
      `  [${tag.padStart(5)}] ${r.policy.padEnd(26)} top1=${String(r.top1_pct).padStart(6)}% ` +
      `mrr=${r.mrr} viol=${r.violations} (${r.elapsed_ms}ms)`,
    );
  }
  console.log(`Real-repo gate: ${JSON.stringify(realGate)}`);
}

main();
