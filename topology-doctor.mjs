import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './contracts.mjs';
import { readUnifiedCapability } from './cli/state.mjs';
import { readCircuitSnapshotReadOnly } from './circuit-breaker.mjs';
import { readCorpseLedger, readDecisionReceipts } from './decision-node.mjs';
import { BEHAVIORAL_GATE_SCHEMA } from './behavioral-gate.mjs';
import { JITRL_SCHEMA, extractCompanionOutcomeEvents } from './jitrl-scheduler.mjs';
import { NL_BRIDGE_SCHEMA } from './nl-intent-bridge.mjs';
import { isSensitiveTarget, loadControl, pathInside } from './m2-policy.mjs';
import { pluginList } from './plugins.mjs';
import { loadVaultRegistry } from './vault-routing.mjs';
import { loadTopologySpecFile, readBoundedIngestSegments, realContained } from './vault-discovery.mjs';

export const TOPOLOGY_DOCTOR_SCHEMA = 'ocerina-topology-doctor-v1';

const COMPONENT_CATALOG = Object.freeze([
  {
    id: 'l0.contracts_isolation',
    layer: 'L0',
    provides: ['hash_contract', 'file_lock', 'isolation'],
    requires: [],
    optional_requires: [],
    fallback: 'hard_stop',
  },
  {
    id: 'l0.policy_hard_gate',
    layer: 'L0',
    provides: ['policy_gate', 'epoch_gate', 'sensitive_filter'],
    requires: ['l0.contracts_isolation'],
    optional_requires: [],
    fallback: 'default_readonly_fail_closed',
  },
  {
    id: 'l0.companion_vault',
    layer: 'L0',
    provides: ['companion_ledger', 'doorplate', 'receipt_store'],
    requires: ['l0.contracts_isolation', 'l0.policy_hard_gate'],
    optional_requires: [],
    fallback: 'stateless_readonly_start',
  },
  {
    id: 'l1.pipes_watch',
    layer: 'L1',
    provides: ['local_pipes', 'watch_lease', 'ingest_stream'],
    requires: ['l0.companion_vault'],
    optional_requires: [],
    fallback: 'local_segments_fallback',
  },
  {
    id: 'l1.generic_ops',
    layer: 'L1',
    provides: ['safe_find', 'safe_read', 'tombstone_pin'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l0.companion_vault'],
    fallback: 'workspace_readonly_without_pins',
  },
  {
    id: 'l1.probe_plugins',
    layer: 'L1',
    provides: ['external_memory_probe', 'plugin_sandbox'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l0.companion_vault', 'l2.circuit_breaker'],
    fallback: 'emit_absence_and_continue',
  },
  {
    id: 'l2.circuit_breaker',
    layer: 'L2',
    provides: ['degraded_skip', 'half_open_recovery'],
    requires: ['l0.contracts_isolation'],
    optional_requires: ['l0.companion_vault'],
    fallback: 'in_memory_ephemeral_breaker',
  },
  {
    id: 'l2.vault_routing',
    layer: 'L2',
    provides: ['metadata_registry', 'route_proposal', 'return_pointer'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l2.circuit_breaker'],
    fallback: 'degrade_to_home_vault',
  },
  {
    id: 'l2.conflict_assembly',
    layer: 'L2',
    provides: ['shadow_frame', 'conflict_tail', 'budget_packer'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l2.vault_routing', 'l4.nl_intent_bridge'],
    fallback: 'single_vault_deterministic_assembly',
  },
  {
    id: 'l3.decision_node',
    layer: 'L3',
    provides: ['checkpoint0', 'corpse_ledger', 'mode_exhaustion_lock'],
    requires: ['l0.contracts_isolation'],
    optional_requires: ['l0.companion_vault'],
    fallback: 'escalate_terminal_fail_closed',
  },
  {
    id: 'l4.schedulers',
    layer: 'L4',
    provides: ['prior_advisory', 'online_advantage_bias', 'ucb_exploration'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l0.companion_vault', 'l2.vault_routing', 'l3.decision_node'],
    fallback: 'static_offline_weights_only',
  },
  {
    id: 'l4.nl_intent_bridge',
    layer: 'L4',
    provides: ['intent_proposal', 'query_expansion', 'injection_taint'],
    requires: ['l0.policy_hard_gate'],
    optional_requires: ['l2.conflict_assembly', 'l2.circuit_breaker'],
    fallback: 'pure_whitespace_lexical_find',
  },
  {
    id: 'l4.host_surfaces',
    layer: 'L4',
    provides: ['cli_facade', 'mcp_4tool_default'],
    requires: ['l0.policy_hard_gate', 'l2.conflict_assembly'],
    optional_requires: ['l0.companion_vault'],
    fallback: 'cli_only_no_live_hooks',
  },
]);

function checkDisjoint(businessDir, companionDir) {
  const b = path.resolve(businessDir);
  const c = path.resolve(companionDir);
  if (pathInside(b, c) || pathInside(c, b)) return false;
  if (fs.existsSync(b) && fs.existsSync(c) && (realContained(b, c) || realContained(c, b))) return false;
  return true;
}

function isBlockingHealth(health) {
  return health === 'corrupt' || health === 'missing' || health === 'impaired';
}

/**
 * Unified read-only L0-L4 topology, local-dependency, and blast-radius self-check.
 * Never mutates business files, companion vaults, or host hooks.
 */
export function inspectTopologyDoctor({
  businessDir = process.cwd(),
  companionDir = null,
  registryPath = null,
  specPath = null,
  registry = null,
  liveHooksEnabled = false,
  nowMs = Date.now(),
} = {}) {
  const biz = path.resolve(businessDir);
  const comp = companionDir ? path.resolve(companionDir) : null;
  const bizExists = fs.existsSync(biz) && fs.statSync(biz).isDirectory();
  const bizSensitive = isSensitiveTarget(biz);
  const compExists = Boolean(comp && fs.existsSync(comp));
  const disjoint = comp ? checkDisjoint(biz, comp) : true;

  // Probe L0 policy & control integrity
  let control = { epoch: 0, revoked: new Set(), lastApproval: null };
  let controlError = null;
  if (compExists) {
    try { control = loadControl(comp); } catch (err) {
      controlError = err instanceof Error ? err.message : String(err);
    }
  }

  // Probe L0 companion unified capability
  let unified = null;
  if (compExists && disjoint && !controlError) {
    try { unified = readUnifiedCapability(comp); } catch (err) {
      unified = { liveness: 'degraded', capability: { missing_pipes: [String(err?.message ?? err)] } };
    }
  }

  // Probe L1 ingest bounded health & plugins
  let ingestDiag = { segments: [], truncated: false, skipped_oversized: 0 };
  if (compExists && disjoint) {
    try { ingestDiag = readBoundedIngestSegments(comp); } catch {
      ingestDiag = { segments: [], truncated: true, skipped_oversized: 0 };
    }
  }
  let plugins = [];
  try { plugins = pluginList({ businessDir: biz, companionDir: comp }); } catch { plugins = []; }

  // Probe L2 circuit breaker
  const circuitSnap = compExists && disjoint
    ? readCircuitSnapshotReadOnly(comp, { nowMs })
    : { count: 0, open_count: 0, open_keys: [], circuits: {} };

  // Probe L2 multi-vault registry (optional)
  let regObj = registry;
  let regError = null;
  if (!regObj && registryPath) {
    try { regObj = loadVaultRegistry(path.resolve(registryPath)); } catch (err) {
      regError = err instanceof Error ? err.message : String(err);
    }
  } else if (!regObj && specPath) {
    try { regObj = loadTopologySpecFile(path.resolve(specPath)); } catch (err) {
      regError = err instanceof Error ? err.message : String(err);
    }
  }
  let regSummary = null;
  if (regObj?.list) {
    const list = regObj.list();
    regSummary = {
      count: list.length,
      active: list.filter((v) => v.status === 'active').length,
      degraded: list.filter((v) => v.status === 'degraded').length,
      offline: list.filter((v) => v.status === 'offline').length,
      revoked: list.filter((v) => v.status === 'revoked').length,
      registry_hash: regObj.registry_hash,
    };
  }

  // Probe L3 decision node ledgers
  let decisionStatus = { receipts: 0, corpses: 0, corrupt: false, error: null };
  if (compExists && disjoint) {
    try {
      const recs = readDecisionReceipts(comp);
      const corps = readCorpseLedger(comp);
      decisionStatus = { receipts: recs.length, corpses: corps.length, corrupt: false, error: null };
    } catch (err) {
      decisionStatus = {
        receipts: 0,
        corpses: 0,
        corrupt: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Probe L4 online scheduler evidence
  const outcomeEvents = compExists && disjoint ? extractCompanionOutcomeEvents(comp) : [];

  // Build per-node raw health assessments
  const rawState = new Map();
  rawState.set('l0.contracts_isolation', {
    health: !bizExists ? 'missing' : (!disjoint ? 'corrupt' : 'healthy'),
    degraded_reason: !bizExists ? 'business_root_missing' : (!disjoint ? 'companion_not_disjoint' : null),
    metrics: { business_exists: bizExists, disjoint },
  });
  rawState.set('l0.policy_hard_gate', {
    health: bizSensitive || controlError ? 'corrupt' : 'healthy',
    degraded_reason: bizSensitive ? 'sensitive_business_root' : controlError,
    metrics: { epoch: control.epoch ?? 0, revoked_count: control.revoked?.size ?? 0 },
  });
  rawState.set('l0.companion_vault', {
    health: !compExists ? 'dormant'
      : (!disjoint || controlError ? 'corrupt'
        : (unified?.liveness === 'alive' ? 'healthy' : 'degraded')),
    degraded_reason: !compExists ? 'companion_uninitialized'
      : (!disjoint ? 'companion_not_disjoint'
        : (controlError ?? (unified?.liveness !== 'alive'
          ? (unified?.capability?.missing_pipes?.join(',') || unified?.liveness || 'degraded') : null))),
    metrics: {
      exists: compExists,
      liveness: unified?.liveness ?? (compExists ? 'degraded' : 'dead'),
      git_consistent: unified?.vaultConsistent ?? false,
    },
  });
  rawState.set('l1.pipes_watch', {
    health: !compExists ? 'dormant' : (ingestDiag.truncated ? 'degraded' : 'healthy'),
    degraded_reason: !compExists ? 'companion_uninitialized'
      : (ingestDiag.truncated ? 'ingest_bounded_truncated' : null),
    metrics: {
      ingest_segments: ingestDiag.segments.length,
      ingest_truncated: ingestDiag.truncated,
      skipped_oversized: ingestDiag.skipped_oversized,
    },
  });
  rawState.set('l1.generic_ops', {
    health: bizExists && !bizSensitive ? 'healthy' : 'impaired',
    degraded_reason: !bizExists ? 'business_root_missing' : (bizSensitive ? 'sensitive_business_root' : null),
    metrics: { read_only_ready: bizExists && !bizSensitive },
  });
  const openPluginCircuits = circuitSnap.open_keys.filter((k) => k.startsWith('plugin:') || k.startsWith('probe:'));
  rawState.set('l1.probe_plugins', {
    health: openPluginCircuits.length ? 'open_circuit' : (plugins.length ? 'healthy' : 'dormant'),
    degraded_reason: openPluginCircuits.length
      ? `circuit_open:${openPluginCircuits.join(',')}`
      : (plugins.length ? null : 'no_external_plugins_registered'),
    metrics: { registered_plugins: plugins.length, open_circuits: openPluginCircuits.length },
  });
  rawState.set('l2.circuit_breaker', {
    health: circuitSnap.open_count > 0 ? 'degraded' : 'healthy',
    degraded_reason: circuitSnap.open_count > 0 ? `open_circuits:${circuitSnap.open_keys.join(',')}` : null,
    metrics: { tracked_circuits: circuitSnap.count, open_circuits: circuitSnap.open_count },
  });
  const openVaultCircuits = circuitSnap.open_keys.filter((k) => k.startsWith('vault:'));
  rawState.set('l2.vault_routing', {
    health: regError ? 'corrupt'
      : (openVaultCircuits.length ? 'open_circuit'
        : (regSummary ? (regSummary.offline > 0 || regSummary.degraded > 0 ? 'degraded' : 'healthy') : 'dormant')),
    degraded_reason: regError
      ?? (openVaultCircuits.length ? `circuit_open:${openVaultCircuits.join(',')}`
        : (!regSummary ? 'no_registry_attached'
          : (regSummary.offline > 0 || regSummary.degraded > 0 ? 'partial_vault_unavailability' : null))),
    metrics: regSummary ?? { attached: false },
  });
  rawState.set('l2.conflict_assembly', {
    health: 'healthy',
    degraded_reason: null,
    metrics: { conflict_aware: true, shadow_default: true },
  });
  rawState.set('l3.decision_node', {
    health: decisionStatus.corrupt ? 'corrupt'
      : (!compExists ? 'dormant' : (decisionStatus.receipts > 0 ? 'healthy' : 'dormant')),
    degraded_reason: decisionStatus.corrupt ? decisionStatus.error
      : (!compExists ? 'companion_uninitialized'
        : (decisionStatus.receipts === 0 ? 'no_active_checkpoints' : null)),
    metrics: { receipts: decisionStatus.receipts, corpses: decisionStatus.corpses },
  });
  rawState.set('l4.schedulers', {
    health: outcomeEvents.length > 0 ? 'healthy' : 'dormant',
    degraded_reason: outcomeEvents.length > 0 ? null : 'awaiting_outcome_events_static_prior_active',
    metrics: {
      behavioral_gate_schema: BEHAVIORAL_GATE_SCHEMA,
      jitrl_schema: JITRL_SCHEMA,
      outcome_events: outcomeEvents.length,
      advisory_only: true,
    },
  });
  rawState.set('l4.nl_intent_bridge', {
    health: 'healthy',
    degraded_reason: null,
    metrics: { schema: NL_BRIDGE_SCHEMA, fallback_mode: 'pure_lexical', advisory_only: true },
  });
  rawState.set('l4.host_surfaces', {
    health: 'healthy',
    degraded_reason: liveHooksEnabled ? null : 'live_hooks_explicitly_disabled',
    metrics: { mcp_default_tools: 4, live_hooks_enabled: Boolean(liveHooksEnabled) },
  });

  // Resolve dependency edges and cascade propagation in topological order
  const nodeMap = new Map();
  const edges = [];
  for (const spec of COMPONENT_CATALOG) {
    const raw = rawState.get(spec.id);
    const failedDeps = [];
    const degradedOptDeps = [];
    for (const depId of spec.requires) {
      edges.push({ from: depId, to: spec.id, kind: 'requires' });
      const depNode = nodeMap.get(depId);
      if (depNode && isBlockingHealth(depNode.health)) failedDeps.push(depId);
    }
    for (const depId of spec.optional_requires) {
      edges.push({ from: depId, to: spec.id, kind: 'optional' });
      const depNode = nodeMap.get(depId);
      if (depNode && (isBlockingHealth(depNode.health) || depNode.health === 'open_circuit')) {
        degradedOptDeps.push(depId);
      }
    }
    let effectiveHealth = raw.health;
    let effectiveReason = raw.degraded_reason;
    if (failedDeps.length && !isBlockingHealth(effectiveHealth)) {
      effectiveHealth = 'impaired';
      effectiveReason = `upstream_required_failed:${failedDeps.join(',')}`;
    }
    const node = {
      id: spec.id,
      layer: spec.layer,
      provides: [...spec.provides],
      requires: [...spec.requires],
      optional_requires: [...spec.optional_requires],
      health: effectiveHealth,
      local_deps_satisfied: failedDeps.length === 0,
      cascade_degraded_from: failedDeps,
      optional_deps_degraded: degradedOptDeps,
      degraded_reason: effectiveReason,
      fallback_behavior: spec.fallback,
      metrics: raw.metrics,
    };
    nodeMap.set(spec.id, node);
  }

  const nodes = [...nodeMap.values()];
  const blastRadius = {};
  for (const node of nodes) {
    if (!isBlockingHealth(node.health) && node.health !== 'open_circuit') continue;
    const impacted = nodes
      .filter((other) => other.cascade_degraded_from.includes(node.id)
        || other.optional_deps_degraded.includes(node.id))
      .map((other) => other.id);
    blastRadius[node.id] = { health: node.health, impacted_nodes: impacted };
  }

  const layers = {};
  for (const layer of ['L0', 'L1', 'L2', 'L3', 'L4']) {
    const group = nodes.filter((n) => n.layer === layer);
    const hasBlocking = group.some((n) => isBlockingHealth(n.health));
    const hasDegraded = group.some((n) => n.health === 'degraded' || n.health === 'open_circuit');
    const allDormant = group.every((n) => n.health === 'dormant');
    layers[layer] = {
      status: hasBlocking ? 'impaired' : (hasDegraded ? 'degraded' : (allDormant ? 'dormant' : 'healthy')),
      healthy: group.filter((n) => n.health === 'healthy').length,
      dormant: group.filter((n) => n.health === 'dormant').length,
      degraded: group.filter((n) => n.health === 'degraded' || n.health === 'open_circuit').length,
      impaired: group.filter((n) => isBlockingHealth(n.health)).length,
      total: group.length,
    };
  }

  const coreIds = ['l0.contracts_isolation', 'l0.policy_hard_gate', 'l2.conflict_assembly'];
  const coreOperational = coreIds.every((id) => !isBlockingHealth(nodeMap.get(id)?.health));
  const anyBlocking = nodes.some((n) => isBlockingHealth(n.health));
  const anyDegraded = nodes.some((n) => n.health === 'degraded' || n.health === 'open_circuit');
  const globalStatus = anyBlocking ? 'impaired' : (anyDegraded ? 'degraded' : 'healthy');

  const nextSteps = [];
  if (!compExists) nextSteps.push('Run `oc init` to initialize isolated companion vault (L0/L1/L3).');
  if (controlError) nextSteps.push('Inspect policy.control.jsonl containment/integrity before continuing.');
  const compNode = nodeMap.get('l0.companion_vault');
  if (compNode?.health === 'degraded') {
    nextSteps.push(
      `Companion vault degraded (${compNode.degraded_reason ?? 'check'}); run \`oc check\` or \`oc replay\`.`,
    );
  }
  if (regError) nextSteps.push(`Multi-vault registry/spec error (${regError}); verify vault topology file.`);
  if (decisionStatus.corrupt) nextSteps.push('Decision ledger integrity failed; run `oc receipts` audit.');
  if (circuitSnap.open_count > 0) {
    nextSteps.push(`Open circuits (${circuitSnap.open_keys.join(', ')}) will auto-probe after cooldown.`);
  }
  if (!nextSteps.length) nextSteps.push('All required L0-L2 invariants are operational; L4 modules stay advisory.');

  const body = {
    schema_version: TOPOLOGY_DOCTOR_SCHEMA,
    global_status: globalStatus,
    core_operational: coreOperational,
    business_root: biz,
    companion_root: comp,
    layers,
    nodes,
    edges,
    open_circuits: circuitSnap.open_keys,
    blast_radius: blastRadius,
    recommended_next_steps: nextSteps,
    read_only: true,
    active_vault_switched: false,
    side_effects_performed: [],
  };
  return { ...body, topology_hash: sha256(body) };
}
