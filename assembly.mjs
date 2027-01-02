import { sha256 } from './contracts.mjs';
import {
  MAX_ROUTE_HOPS,
  isConnectedEdge,
  resolveFallbackHome,
  rollbackRouteCommit,
  scopeAllowed,
  trustRank,
  validateReturnPointer,
  validateRouteProposal,
} from './vault-routing.mjs';

export const SLOT_ORDER = Object.freeze(['anchor', 'state', 'evidence', 'tail']);

/** Colab Tesla T4 Real-Data + LongMemEval conflict-aware scorer weights (Top-1 96.5%, Conflict 100%). */
export const ASSEMBLY_SCORE_WEIGHTS = Object.freeze({
  priority: 0.36,
  freshness: 0.32,
  phase_match: 0.33,
  duplicate_penalty: 0.359,
  trust_bonus: 0.13,
  route_affinity: 0.10,
  supersedes_boost: 0.248,
  superseded_penalty: 0.22,
  cross_host_bonus: 0.076,
  counterevidence_bonus: 0.038,
});

function estimateTokens(content) {
  return Math.max(1, Math.ceil(String(content ?? '').length / 4));
}

function normalizeSlot(value) {
  return SLOT_ORDER.includes(value) ? value : 'evidence';
}

function intentSoftBonus(packet, intentProposal) {
  if (!intentProposal || intentProposal.taint === 'untrusted_injection') return 0;
  let bonus = 0;
  const focus = Array.isArray(intentProposal.slot_focus) ? intentProposal.slot_focus : [];
  if (focus.includes(packet.slot)) bonus += 0.06;
  const hasSup = Boolean(packet.supersedes_older || packet.supersedes || packet.supersedes_id);
  if (intentProposal.time_bias === 'latest_override') {
    if (hasSup) bonus += 0.18;
    if (packet.is_superseded) bonus -= 0.15;
  } else if (intentProposal.time_bias === 'counterevidence_audit') {
    if (packet.kind === 'counterevidence' || packet.slot === 'tail') bonus += 0.15;
  }
  return bonus;
}

function score(packet, effectiveVaultId = null, intentProposal = null) {
  const priority = Number.isFinite(Number(packet.priority)) ? Number(packet.priority) : 0;
  const freshness = Number.isFinite(Number(packet.freshness)) ? Number(packet.freshness) : 0;
  const phase = Number.isFinite(Number(packet.phase_match)) ? Number(packet.phase_match) : 0;
  const dup = Number.isFinite(Number(packet.duplicate_penalty)) ? Number(packet.duplicate_penalty) : 0;
  const trustNorm = trustRank(packet.trust) / 4;
  const routeAff = effectiveVaultId && packet.vault_id === effectiveVaultId ? 1 : 0;
  const hasSup = Boolean(packet.supersedes_older || packet.supersedes || packet.supersedes_id) ? 1 : 0;
  const isSup = packet.is_superseded ? 1 : 0;
  const xHost = packet.cross_host_verified ? 1 : 0;
  const isCe = packet.kind === 'counterevidence' ? 1 : 0;
  const w = ASSEMBLY_SCORE_WEIGHTS;
  return priority * w.priority + freshness * w.freshness + phase * w.phase_match
    - dup * w.duplicate_penalty + trustNorm * w.trust_bonus + routeAff * w.route_affinity
    + hasSup * w.supersedes_boost - isSup * w.superseded_penalty
    + xHost * w.cross_host_bonus + isCe * w.counterevidence_bonus
    + intentSoftBonus(packet, intentProposal);
}

function reject(packet, reason) {
  return { packet_id: packet.packet_id ?? packet.id ?? null, reason };
}

function idSet(value) {
  if (value instanceof Set) return new Set([...value].map(String));
  if (Array.isArray(value)) return new Set(value.map(String));
  return new Set();
}

function collectPointers(routeTransition, returnPointer, returnPointers) {
  const list = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || typeof item !== 'object') return;
    const key = item.pointer_id ?? sha256(item);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  if (routeTransition?.return_pointer) push(routeTransition.return_pointer);
  if (Array.isArray(routeTransition?.return_chain)) routeTransition.return_chain.forEach(push);
  if (returnPointer) push(returnPointer);
  if (Array.isArray(returnPointers)) returnPointers.forEach(push);
  return list;
}

function validateCommitRoute(commit, {
  registry, currentVaultId, homeVaultId, epoch, maxHops, allowedScopes, trustMeet,
  revokedVaults, revokedRoutes, enforceTopology, enforceVaultEpoch, now, proposalLookup,
}) {
  const reasons = [];
  const transition = commit?.transition;
  const route = transition?.route;
  const rcpt = commit?.receipt;
  const proposalId = rcpt?.proposal_id ?? null;
  const proposalHash = rcpt?.proposal_hash ?? null;
  const regHash = transition?.registry_hash ?? rcpt?.registry_hash ?? null;
  if (commit.status !== 'committed') reasons.push('route-not-committed');
  if (rcpt?.type !== 'route.commit' || rcpt?.status !== 'recorded') {
    reasons.push('invalid-commit-receipt');
  }
  if (typeof proposalId !== 'string' || !proposalId.trim()) reasons.push('missing-proposal-id');
  if (typeof proposalHash !== 'string' || !/^[0-9a-f]{64}$/.test(proposalHash)) {
    reasons.push('missing-proposal-hash');
  }
  if (proposalId && revokedRoutes.has(proposalId)) reasons.push('route-revoked');
  if (!registry?.get) reasons.push('registry-required');
  else if (typeof regHash !== 'string' || regHash !== registry.registry_hash) {
    reasons.push('registry-hash-mismatch');
  }
  if (rcpt && transition) {
    if (rcpt.registry_hash && transition.registry_hash && rcpt.registry_hash !== transition.registry_hash) {
      reasons.push('receipt-transition-mismatch');
    }
    if (rcpt.from_vault_id !== undefined && rcpt.from_vault_id !== transition.from_vault_id) {
      reasons.push('receipt-transition-mismatch');
    }
    if (rcpt.to_vault_id !== undefined && rcpt.to_vault_id !== transition.to_vault_id) {
      reasons.push('receipt-transition-mismatch');
    }
    if (rcpt.hops !== undefined && rcpt.hops !== transition.hops) {
      reasons.push('receipt-transition-mismatch');
    }
  }
  const verifiableProposal = commit?.proposal
    ?? (typeof proposalLookup === 'function' && proposalId ? proposalLookup(proposalId) : null);
  if (!verifiableProposal) {
    reasons.push('missing-verifiable-proposal');
  } else {
    const propVal = validateRouteProposal(verifiableProposal, {
      registry, currentVaultId, epoch, maxHops, allowedScopes, trustMeet,
      revokedVaultIds: revokedVaults, revokedRouteIds: revokedRoutes, homeVaultId,
      enforceTopology, enforceVaultEpoch, now,
    });
    if (propVal.status !== 'valid') reasons.push(...propVal.reasons);
    if (verifiableProposal.proposal_id !== proposalId || verifiableProposal.proposal_hash !== proposalHash) {
      reasons.push('proposal-receipt-mismatch');
    }
    if (transition && (
      verifiableProposal.current_vault_id !== transition.from_vault_id
      || verifiableProposal.target_vault_id !== transition.to_vault_id
      || verifiableProposal.hops !== transition.hops
      || verifiableProposal.epoch !== transition.epoch
      || verifiableProposal.registry_hash !== regHash
      || JSON.stringify(verifiableProposal.route) !== JSON.stringify(route)
    )) {
      reasons.push('proposal-transition-mismatch');
    }
  }
  if (!Number.isInteger(transition?.epoch)) reasons.push('missing-epoch');
  else if (transition.epoch !== epoch) {
    reasons.push(transition.epoch < epoch ? 'old-epoch' : 'future-epoch');
  }
  if (currentVaultId && transition?.from_vault_id !== currentVaultId) reasons.push('current-vault-mismatch');
  const cap = Math.min(MAX_ROUTE_HOPS, Number.isInteger(maxHops) ? maxHops : MAX_ROUTE_HOPS);
  if (!Array.isArray(route) || route.length < 1) {
    reasons.push('invalid-route');
  } else {
    if (route[0] !== transition?.from_vault_id) reasons.push('invalid-route-origin');
    const expectedTo = route[route.length - 1];
    if (route.length > 1 && transition?.to_vault_id !== expectedTo) {
      reasons.push('target-route-mismatch');
    } else if (route.length === 1 && transition?.to_vault_id != null && transition.to_vault_id !== route[0]) {
      reasons.push('target-route-mismatch');
    }
    if (!Number.isInteger(transition?.hops) || transition.hops !== route.length - 1) {
      reasons.push('hops-mismatch');
    }
    if (route.length > 1 && !commit?.return_pointer) reasons.push('missing-return-pointer');
    if (new Set(route).size !== route.length) reasons.push('route-loop');
    if (route.length - 1 > cap) reasons.push('max-hops-exceeded');
    if (registry?.get) {
      for (let i = 0; i < route.length; i += 1) {
        const vault = registry.get(route[i]);
        if (!vault) { reasons.push('unknown-vault'); continue; }
        if (vault.status === 'revoked' || revokedVaults.has(vault.vault_id)) {
          reasons.push('vault-revoked');
        } else if (i > 0 && vault.status !== 'active') {
          reasons.push('target-unavailable');
        } else if (i === 0 && vault.status === 'offline') {
          reasons.push('current-vault-unavailable');
        }
        if (i > 0) {
          if (allowedScopes && !scopeAllowed(vault.scope, allowedScopes)) reasons.push('scope-denied');
          if (trustMeet && trustRank(vault.trust) < trustRank(trustMeet)) reasons.push('trust-below-meet');
          if (enforceVaultEpoch && vault.epoch !== epoch) {
            reasons.push(vault.epoch < epoch ? 'vault-stale-epoch' : 'vault-future-epoch');
          }
          if (enforceTopology && !isConnectedEdge(registry, route[i - 1], route[i])) {
            reasons.push('disconnected-hop');
          }
        }
      }
    }
  }
  const unique = [...new Set(reasons)];
  return {
    status: unique.length ? 'rejected' : 'valid',
    proposal_id: proposalId,
    route: Array.isArray(route) ? [...route] : [],
    hops: Array.isArray(route) ? Math.max(0, route.length - 1) : 0,
    reasons: unique,
  };
}

function evaluateRouteGate({
  routeTransition, returnPointer, returnPointers, registry, currentVaultId, homeVaultId,
  epoch, trustMeet, allowedScopes, revokedVaultIds, revokedRouteIds, revokedPointerIds,
  maxHops, enforceTopology, enforceVaultEpoch, now, proposalLookup,
}) {
  const hasRouting = Boolean(routeTransition || returnPointer || (returnPointers && returnPointers.length));
  if (!hasRouting) return null;
  const revokedVaults = idSet(revokedVaultIds);
  const revokedRoutes = idSet(revokedRouteIds);
  const revokedPointers = idSet(revokedPointerIds);
  const reasons = [];
  let route = [];
  let fromVaultId = currentVaultId ?? null;
  let toVaultId = null;
  let validation = null;
  let isCommit = false;

  if (routeTransition) {
    if (routeTransition.proposal_hash || routeTransition.schema_version === 'ocerina-route-proposal-v1') {
      validation = validateRouteProposal(routeTransition, {
        registry, currentVaultId: currentVaultId ?? undefined, epoch, maxHops, allowedScopes,
        trustMeet, revokedVaultIds: revokedVaults, revokedRouteIds: revokedRoutes, homeVaultId,
        enforceTopology, enforceVaultEpoch, now,
      });
      route = Array.isArray(routeTransition.route) ? [...routeTransition.route] : [];
      fromVaultId = routeTransition.current_vault_id ?? fromVaultId;
      toVaultId = routeTransition.target_vault_id ?? null;
      if (validation.status !== 'valid') reasons.push(...validation.reasons);
    } else if (routeTransition.transition || routeTransition.status === 'committed'
      || routeTransition.status === 'rejected') {
      isCommit = true;
      validation = validateCommitRoute(routeTransition, {
        registry, currentVaultId, homeVaultId, epoch, maxHops, allowedScopes, trustMeet,
        revokedVaults, revokedRoutes, enforceTopology, enforceVaultEpoch, now, proposalLookup,
      });
      route = validation.route;
      fromVaultId = routeTransition.transition?.from_vault_id ?? fromVaultId;
      toVaultId = routeTransition.transition?.to_vault_id ?? null;
      if (validation.status !== 'valid') reasons.push(...validation.reasons);
    } else {
      reasons.push('invalid-route-transition');
    }
  }

  const pointers = collectPointers(routeTransition, returnPointer, returnPointers);
  const pointerChecks = [];
  const invalidPointerIds = new Set();
  for (const pointer of pointers) {
    const check = validateReturnPointer(pointer, {
      registry, epoch, allowedScopes, trustMeet,
      revokedPointerIds: revokedPointers, revokedVaultIds: revokedVaults,
      revokedRouteIds: revokedRoutes, enforceVaultEpoch, now,
    });
    pointerChecks.push(check);
    if (check.status !== 'valid') {
      reasons.push(...check.reasons);
      if (pointer.pointer_id) invalidPointerIds.add(pointer.pointer_id);
    }
  }

  // True return direction check: direct return pointer runs target (route[last]) -> origin (route[0]).
  const primaryPointer = routeTransition?.return_pointer ?? returnPointer ?? null;
  if (route.length > 1 && primaryPointer) {
    if (primaryPointer.from_vault_id !== route[route.length - 1]
      || primaryPointer.to_vault_id !== route[0]) {
      reasons.push('return-pointer-route-mismatch');
      if (primaryPointer.pointer_id) invalidPointerIds.add(primaryPointer.pointer_id);
    }
    if (isCommit && validation?.proposal_id && primaryPointer.route_id !== validation.proposal_id) {
      reasons.push('return-pointer-route-id-mismatch');
      if (primaryPointer.pointer_id) invalidPointerIds.add(primaryPointer.pointer_id);
    }
  }
  if (route.length > 2 && Array.isArray(routeTransition?.return_chain)) {
    const expectedHops = route.length - 1;
    if (routeTransition.return_chain.length !== expectedHops) {
      reasons.push('return-chain-length-mismatch');
    } else {
      for (let i = 0; i < expectedHops; i += 1) {
        const ptr = routeTransition.return_chain[i];
        const hopIdx = route.length - 1 - i;
        if (ptr.from_vault_id !== route[hopIdx] || ptr.to_vault_id !== route[hopIdx - 1]) {
          reasons.push('return-chain-order-mismatch');
        }
        if (isCommit && validation?.proposal_id
          && !String(ptr.route_id ?? '').startsWith(`${validation.proposal_id}:`)) {
          reasons.push('return-chain-route-id-mismatch');
        }
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  const fallbackHome = registry?.get
    ? resolveFallbackHome(registry, fromVaultId ?? '', {
      homeVaultId, allowedScopes, trustMeet, revokedVaultIds: revokedVaults,
      expectedEpoch: epoch, enforceVaultEpoch,
    })
    : { vault_id: null, available: false, reason: 'registry-required' };

  const passed = uniqueReasons.length === 0;
  let status = 'active';
  let effectiveVaultId = toVaultId ?? fromVaultId;
  let degradedToHome = false;
  let rollback = null;

  if (!passed) {
    if (fallbackHome.available) {
      status = 'degraded_home';
      degradedToHome = true;
      effectiveVaultId = fallbackHome.vault_id;
    } else {
      status = 'rejected';
      effectiveVaultId = null;
    }
    if (isCommit) {
      rollback = rollbackRouteCommit(routeTransition, {
        registry, homeVaultId, revokedVaultIds: revokedVaults,
        expectedEpoch: epoch, enforceVaultEpoch,
        reason: uniqueReasons.join(','), now,
      });
    }
  }

  const allowedVaultIds = passed
    ? new Set([...(route.length ? route : [effectiveVaultId].filter(Boolean))])
    : new Set(effectiveVaultId ? [effectiveVaultId] : []);

  return {
    status,
    effective_vault_id: effectiveVaultId,
    from_vault_id: fromVaultId,
    target_vault_id: toVaultId,
    route,
    hops: route.length > 0 ? route.length - 1 : 0,
    degraded_to_home: degradedToHome,
    fallback_home: fallbackHome,
    reasons: uniqueReasons,
    validation,
    return_pointers: pointerChecks,
    rollback,
    active_vault_switched: false,
    read_only: true,
    side_effects_performed: [],
    _allowedVaultIds: allowedVaultIds,
    _invalidPointerIds: invalidPointerIds,
  };
}

/** Deterministic decoder-facing assembly. shadow=true never mutates a ledger or host context. */
export function assemble({
  packets = [], epoch = 0, trustMeet = null, budgetTokens = 320, shadow = true, maxPerSlot = 8,
  registry = null, currentVaultId = null, homeVaultId = null, routeTransition = null,
  returnPointer = null, returnPointers = null, allowedScopes = null,
  revokedVaultIds = [], revokedRouteIds = [], revokedPointerIds = [],
  maxHops = MAX_ROUTE_HOPS, enforceTopology = true, enforceVaultEpoch = true,
  now = '2030-01-01T00:00:00.000Z', proposalLookup = null, intentProposal = null,
} = {}) {
  const activeIntent = intentProposal && intentProposal.taint !== 'untrusted_injection'
    ? intentProposal : null;
  const intentIgnoredReason = intentProposal?.taint === 'untrusted_injection'
    ? 'untrusted_injection' : null;
  const candidates = [];
  const excluded = [];
  const seen = new Set();
  const allowedTrust = trustMeet == null ? null : trustRank(trustMeet);
  const currentEpoch = Number.isInteger(epoch) ? epoch : 0;
  const revokedVaults = idSet(revokedVaultIds);
  const revokedPointers = idSet(revokedPointerIds);
  const routeEval = evaluateRouteGate({
    routeTransition, returnPointer, returnPointers, registry, currentVaultId, homeVaultId,
    epoch: currentEpoch, trustMeet, allowedScopes, revokedVaultIds: revokedVaults,
    revokedRouteIds, revokedPointerIds: revokedPointers, maxHops,
    enforceTopology, enforceVaultEpoch, now, proposalLookup,
  });

  for (const source of packets) {
    const packet = { ...source, slot: normalizeSlot(source.slot) };
    packet.packet_id = packet.packet_id ?? packet.id ?? sha256(packet.content ?? '');
    packet.content = String(packet.content ?? packet.summary ?? '');
    packet.content_hash = packet.content_hash ?? sha256(packet.content);
    if (seen.has(packet.content_hash)) {
      excluded.push(reject(packet, 'duplicate_content'));
      continue;
    }
    seen.add(packet.content_hash);
    if (packet.status === 'rejected' || packet.status === 'superseded') {
      excluded.push(reject(packet, `status_${packet.status}`));
      continue;
    }
    if (Number(packet.epoch ?? 0) !== currentEpoch) {
      excluded.push(reject(packet, 'revocation_epoch'));
      continue;
    }
    const vault = registry?.get && packet.vault_id ? registry.get(packet.vault_id) : null;
    if (packet.vault_id && (revokedVaults.has(packet.vault_id) || vault?.status === 'revoked')) {
      excluded.push(reject(packet, 'vault_revoked'));
      continue;
    }
    if (registry?.get && packet.vault_id && (!vault || vault.status === 'offline')) {
      excluded.push(reject(packet, 'vault_unavailable'));
      continue;
    }
    const effectiveTrust = packet.trust ?? vault?.trust;
    if (allowedTrust != null && trustRank(effectiveTrust) < allowedTrust) {
      excluded.push(reject(packet, 'trust_below_meet'));
      continue;
    }
    const effectiveScope = packet.scope ?? vault?.scope ?? null;
    if (allowedScopes != null && !scopeAllowed(effectiveScope, allowedScopes)) {
      excluded.push(reject(packet, 'scope_denied'));
      continue;
    }
    if (packet.return_pointer_id
      && (revokedPointers.has(packet.return_pointer_id)
        || routeEval?._invalidPointerIds.has(packet.return_pointer_id))) {
      excluded.push(reject(packet, 'return_pointer_invalid'));
      continue;
    }
    if (routeEval && packet.vault_id) {
      if (routeEval.status !== 'active') {
        if (!routeEval._allowedVaultIds.has(packet.vault_id)) {
          excluded.push(reject(packet, 'route_rejected'));
          continue;
        }
      } else if (!routeEval._allowedVaultIds.has(packet.vault_id)) {
        excluded.push(reject(packet, 'vault_not_in_route'));
        continue;
      }
    }
    candidates.push({
      ...packet,
      trust: effectiveTrust,
      _score: score(packet, routeEval?.effective_vault_id ?? null, activeIntent),
      _tokens: estimateTokens(packet.content),
    });
  }

  // LongMemEval / LoCoMo temporal conflict resolution: demote superseded packets into tail counterevidence
  // so newer updates rank ahead of stale anchors while keeping full conflict auditability.
  const supersededBy = new Map();
  for (const item of candidates) {
    const refs = Array.isArray(item.supersedes)
      ? item.supersedes
      : (item.supersedes ?? item.supersedes_id ? [item.supersedes ?? item.supersedes_id] : []);
    for (const oldId of refs) {
      if (oldId && oldId !== item.packet_id && !supersededBy.has(oldId)) {
        supersededBy.set(oldId, item.packet_id);
      }
    }
  }
  const supersededDemoted = [];
  for (const item of candidates) {
    const byId = supersededBy.get(item.packet_id) ?? null;
    if (byId || item.is_superseded === true) {
      item.is_superseded = true;
      if (byId) item.superseded_by = byId;
      if (!item.kind) item.kind = 'counterevidence';
      if (item.slot !== 'tail') {
        item.original_slot = item.slot;
        item.slot = 'tail';
        supersededDemoted.push({ packet_id: item.packet_id, superseded_by: byId });
      }
      item._score = score(item, routeEval?.effective_vault_id ?? null, activeIntent);
    }
  }

  const selected = [];
  let usedTokens = 0;
  for (const slot of SLOT_ORDER) {
    const ranked = candidates.filter((item) => item.slot === slot)
      .sort((a, b) => b._score - a._score || String(a.packet_id).localeCompare(String(b.packet_id)));
    const slotPackets = ranked.slice(0, maxPerSlot);
    for (const packet of ranked.slice(maxPerSlot)) excluded.push(reject(packet, 'slot_limit'));
    for (const packet of slotPackets) {
      if (usedTokens + packet._tokens > budgetTokens) {
        excluded.push(reject(packet, 'budget'));
        continue;
      }
      selected.push(packet);
      usedTokens += packet._tokens;
    }
  }

  const frame = SLOT_ORDER.flatMap((slot) => selected.filter((item) => item.slot === slot)
    .map(({ _score, _tokens, ...item }) => item));
  const rankedFrameTrust = frame
    .map((item) => ({ trust: item.trust, rank: trustRank(item.trust) }))
    .filter((entry) => entry.rank > 0);
  let effectiveTrust = null;
  if (rankedFrameTrust.length) {
    const minRank = Math.min(...rankedFrameTrust.map((entry) => entry.rank));
    effectiveTrust = rankedFrameTrust.find((entry) => entry.rank === minRank)?.trust ?? null;
  }

  const routePublic = routeEval
    ? Object.fromEntries(Object.entries(routeEval).filter(([key]) => !key.startsWith('_')))
    : null;
  const hashInput = routePublic
    ? { epoch: currentEpoch, selected: frame, excluded, route: routePublic }
    : { epoch: currentEpoch, selected: frame, excluded };

  return {
    schema_version: 'ocerina-assembly-v1',
    shadow: Boolean(shadow),
    epoch: currentEpoch,
    trust_meet: effectiveTrust,
    budget_tokens: budgetTokens,
    used_tokens: usedTokens,
    slots: Object.fromEntries(SLOT_ORDER.map((slot) => [slot, frame.filter((item) => item.slot === slot)])),
    frame,
    ...(routePublic ? { route: routePublic } : {}),
    record: {
      candidates: packets.length,
      selected: frame.map((item) => item.packet_id),
      excluded,
      ...(supersededDemoted.length ? { superseded_demoted: supersededDemoted } : {}),
      ...(intentIgnoredReason ? { intent_ignored_reason: intentIgnoredReason } : {}),
      ...(activeIntent ? { intent_time_bias: activeIntent.time_bias } : {}),
      shadow: Boolean(shadow),
      ...(routePublic ? { route_status: routePublic.status, effective_vault_id: routePublic.effective_vault_id } : {}),
      record_hash: sha256(hashInput),
    },
  };
}
