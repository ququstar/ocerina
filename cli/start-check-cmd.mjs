import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "../contracts.mjs";
import { commitCompanion, openFrame, scan, view as rawView } from "../m1-5-companion.mjs";
import { isSensitiveTarget, loadControl } from "../m2-policy.mjs";
import { runIngestHook } from "../ingest-hook.mjs";
import { check as gateCheck, createGate } from "../gate.mjs";
import {
  appendReceipt,
  loadMutedNudges,
  loadNudgeGateState,
  loadSeenHashes,
  projectFrame,
  recordSeenHashes,
  renderTextFrame,
  saveMutedNudges,
  saveNudgeGateState,
  summarizeReceipts,
} from "../projector.mjs";
import { watchStatus } from "../watch.mjs";
import { appendDoorplate, appendRuntimeReceipt, makeDoorplate, resolveDoorplate } from "../reality-layer.mjs";
import {
  AVAILABLE_COMPONENT,
  buildP0LocalFallback,
  compactSegmentRecord,
  componentHintLine,
  computeReceiptBackoff,
  defaultDisabledForScan,
  markerPathForSession,
  p0SessionFact,
  readIngestSegments,
  readLatestScan,
  readMemoryBackendFact,
  readUnifiedCapability,
  readWatchDeltas,
  resolveFrameHash,
  runAutoPlugins,
  watchDeltaLine,
} from "./state.mjs";

export async function runStartCommand({ opts, business, companion, resolvedPolicy, shared }) {
  if (isSensitiveTarget(business)) {
    throw new Error(`policy-denied: sensitive-private-target ${business}`);
  }
  const disablePipe = defaultDisabledForScan(opts, Boolean(resolvedPolicy.policy));
  const scanResult = scan({ ...shared, runPipes: true, disablePipe });
  const pluginEvidence = await runAutoPlugins({
    business,
    companion,
    session: opts.session,
    epoch: scanResult?.epoch ?? 0,
    budgetMs: Number.isFinite(opts.budgetMs) ? Math.max(1, opts.budgetMs) : 2000,
  });
  const state = rawView({ companion });
  const watchDeltas = readWatchDeltas(companion);
  const segments = readIngestSegments(companion);
  const afterCompact = Boolean(opts.afterCompact);
  const deepCall = Boolean(opts.deepCall);
  const p0Fallback = opts.p0Input
    ? { mode: "host-input", evidence: [] }
    : buildP0LocalFallback(segments, {
        session: opts.session,
        afterCompact,
        deepCall,
        mode: opts.mode ?? "default",
        epoch: state?.epoch ?? scanResult?.epoch ?? 0,
      });
  const additions = [...(p0Fallback.evidence ?? []), ...pluginEvidence];
  const effectiveScan = additions.length
    ? { ...scanResult, evidence: [...(scanResult.evidence ?? []), ...additions] }
    : scanResult;
  let mutedNudges = loadMutedNudges(companion);
  if (opts.muteNudge?.length || opts.unmuteNudge?.length) {
    const nextMuted = new Set(mutedNudges);
    for (const id of opts.muteNudge ?? []) {
      nextMuted.add(id);
      appendReceipt(companion, { event: "muted", ref: id, session_id: opts.session ?? null });
    }
    for (const id of opts.unmuteNudge ?? []) {
      nextMuted.delete(id);
      appendReceipt(companion, { event: "unmuted", ref: id, session_id: opts.session ?? null });
    }
    mutedNudges = saveMutedNudges(companion, [...nextMuted]);
  }
  const nudgeState = loadNudgeGateState(companion, opts.session);
  const nextTick = nudgeState.tick + 1;
  if (opts.unmuteNudge?.length) nudgeState.gate.last_nudge_at = -Infinity;
  const forceRefresh = Boolean(
    afterCompact || deepCall || opts.force || opts.muteNudge?.length || opts.unmuteNudge?.length,
  );
  const projection = projectFrame({
    scanResult: effectiveScan,
    state,
    lens: opts.lens ?? "warm",
    mode: opts.mode ?? "default",
    seenHashes: loadSeenHashes(companion),
    maxTokens: opts.maxTokens,
    afterCompact,
    deepCall,
    mutedNudges,
    gate: nudgeState.gate,
    now: nextTick,
  });
  saveNudgeGateState(companion, opts.session, { tick: nextTick, gate: nudgeState.gate });
  const segmentLines = [...watchDeltas.map(watchDeltaLine), ...segments.flatMap((record) => [
    `+ ingest:segment ${record.segment_id} status=${record.status}`,
    `aperture open ${record.segment_id}`,
  ])];
  const fullProjectionText = segmentLines.length ? `${projection.text}\n${segmentLines.join("\n")}` : projection.text;
  const stableText = fullProjectionText
    .split("\n")
    .filter((line) => !line.includes(" p1:runtime "))
    .map((line) => line.replace(/ \(\d+ms\)/g, ""))
    .join("\n");
  const stableHash = sha256({
    text: stableText,
    epoch: projection.epoch,
    degraded: Boolean(scanResult.capability?.degraded),
  });
  const ref = `projection:${stableHash.slice(0, 16)}`;
  const deliveryReason = afterCompact ? "post-compact-rehydrate" : deepCall ? "deep-call-pop" : "start";
  const doorplateCandidate = makeDoorplate({
    ref,
    scope: opts.scope ?? scanResult.scope ?? null,
    epoch: projection.epoch ?? 0,
    receipt: sha256({ event: "delivered", ref, session_id: opts.session ?? null, reason: deliveryReason }),
    hash: stableHash,
    source: { kind: "projection", file: "projections.jsonl", ref },
    expires_at: opts.expiresAt ?? null,
  });
  fs.mkdirSync(companion, { recursive: true });
  const doorplateControl = loadControl(companion);
  const resolvedDoorplate = resolveDoorplate(companion, ref, {
    scope: opts.scope ?? null,
    revoked: doorplateControl.revoked,
  });
  let doorplate;
  if (resolvedDoorplate && resolvedDoorplate.expires_at === doorplateCandidate.expires_at) {
    doorplate = resolvedDoorplate;
  } else {
    appendDoorplate(companion, doorplateCandidate);
    doorplate = resolveDoorplate(companion, ref, {
      scope: opts.scope ?? null,
      revoked: doorplateControl.revoked,
    }) ?? doorplateCandidate;
  }
  const marker = markerPathForSession(companion, opts.session);
  const prior = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "";
  fs.writeFileSync(marker, stableHash + "\n", "utf8");
  const okCount = segments.filter((r) => r.status === "ok").length;
  const blockedCount = segments.filter((r) => r.status === "blocked").length;
  const receiptSummary = summarizeReceipts(companion);
  const receiptBackoff = computeReceiptBackoff(receiptSummary);
  const applyBackoff = receiptBackoff.active && !afterCompact && !deepCall && !opts.force;
  const effectiveNudges = applyBackoff ? [] : projection.nudges;
  const effectiveNudgeGate = {
    ...projection.nudge_gate,
    ...(applyBackoff ? { nudged: false, reason: "receipt-backoff" } : {}),
    backoff: receiptBackoff,
  };
  if (prior === stableHash && !forceRefresh) {
    appendRuntimeReceipt(companion, {
      event: "session_start",
      state: "alive",
      status: "active",
      liveness: "alive",
      session_id: opts.session ?? null,
      reason: "quiet-check",
      idempotency_key: `session_start:${opts.session ?? "default"}:${ref}`,
      meta: { ref, doorplate: doorplate.doorplate_hash },
    });
    const commitInfo = commitCompanion({ business, companion, message: "companion start quiet check" });
    const unified = readUnifiedCapability(companion, commitInfo.capability);
    const quietControl = fs.existsSync(companion)
      ? loadControl(companion)
      : { epoch: 0, revoked: new Set(), lastApproval: null };
    const memoryBackend = readMemoryBackendFact(business, companion, quietControl);
    const quietLine = `无变化 · Ref ${ref} · 门牌 ${segments.length} 条 (ok=${okCount}, blocked=${blockedCount})`;
    if (opts.json) {
      console.log(JSON.stringify({
        operation: "start",
        changed: false,
        quiet: true,
        rehydrated: false,
        liveness: unified.liveness,
        p0_mode: p0Fallback.mode,
        p0_session: p0SessionFact(p0Fallback.mode, segments),
        memory_backend: memoryBackend,
        ref,
        text: quietLine,
        commit: commitInfo.commit,
        degraded: unified.capability.degraded,
        capability: unified.capability,
        available_component: AVAILABLE_COMPONENT,
        compile_manifest: projection.compile_manifest,
        deferred_l2: projection.deferred_l2,
        nudges: effectiveNudges,
        nudge_gate: effectiveNudgeGate,
        muted_nudges: projection.muted_nudges,
        segments: segments.map((record) => ({
          segment_id: record.segment_id,
          status: record.status,
          open: `aperture open ${record.segment_id}`,
        })),
        doorplate,
      }));
    } else {
      console.log(quietLine);
    }
    return;
  }
  fs.appendFileSync(
    path.join(companion, "projections.jsonl"),
    JSON.stringify({ ref, projection: fullProjectionText }) + "\n",
  );
  appendReceipt(companion, { event: "delivered", ref, session_id: opts.session ?? null, reason: deliveryReason });
  appendRuntimeReceipt(companion, {
    event: "session_start",
    state: "alive",
    status: "active",
    liveness: "alive",
    session_id: opts.session ?? null,
    reason: deliveryReason,
    idempotency_key: `session_start:${opts.session ?? "default"}:${ref}`,
    meta: { ref, doorplate: doorplate.doorplate_hash },
  });
  const commitInfo = commitCompanion({
    business,
    companion,
    message: afterCompact ? "companion start post-compact rehydrate" : "companion start projection",
  });
  const unified = readUnifiedCapability(companion, commitInfo.capability);
  const startControl = fs.existsSync(companion)
    ? loadControl(companion)
    : { epoch: 0, revoked: new Set(), lastApproval: null };
  const memoryBackend = readMemoryBackendFact(business, companion, startControl);
  const header = afterCompact ? "开始 (压缩后重醒 · 重读坐标)" : "开始";
  const isBreathFlow = opts.mode === "breath" && projection.deferred_l2.length > 0;
  const quietNudgeLines = applyBackoff || isBreathFlow;
  const lines = [
    header,
    fullProjectionText,
    ...(quietNudgeLines ? [] : [componentHintLine(unified.liveness)]),
    `Ref ${ref}`,
    `aperture open ${ref}`,
  ];
  if (opts.json) {
    console.log(JSON.stringify({
      operation: "start",
      changed: prior !== stableHash,
      quiet: false,
      rehydrated: afterCompact,
      reason: afterCompact ? "post-compact-rehydrate" : deepCall ? "deep-call-pop" : null,
      liveness: unified.liveness,
      p0_mode: p0Fallback.mode,
      p0_session: p0SessionFact(p0Fallback.mode, segments),
      memory_backend: memoryBackend,
      ref,
      doorplate,
      text: lines.join("\n"),
      commit: commitInfo.commit,
      degraded: unified.capability.degraded,
      capability: unified.capability,
      available_component: AVAILABLE_COMPONENT,
      compile_manifest: projection.compile_manifest,
      deferred_l2: projection.deferred_l2,
      nudges: effectiveNudges,
      nudge_gate: effectiveNudgeGate,
      muted_nudges: projection.muted_nudges,
      segments: segments.map((record) => ({
        segment_id: record.segment_id,
        status: record.status,
        open: `aperture open ${record.segment_id}`,
      })),
      watch_deltas: watchDeltas,
    }));
    return;
  }
  console.log(lines.join("\n"));
}

export function runCheckCommand({ business, companion, resolvedPolicy }) {
  const unified = readUnifiedCapability(companion);
  const control = fs.existsSync(companion) ? loadControl(companion) : { epoch: 0, revoked: new Set() };
  const missing = unified.capability.missing_pipes;
  const businessGit = fs.existsSync(path.join(business, ".git")) ? "available" : "not-a-git-repo";
  const mutedNudges = loadMutedNudges(companion);
  const segments = readIngestSegments(companion);
  const okCount = segments.filter((r) => r && r.status === "ok").length;
  const p0Mode = okCount > 0 ? "local-segments-fallback" : "missing";
  const watcher = watchStatus({ companion });
  const memoryBackend = readMemoryBackendFact(business, companion, control);
  const nextStep =
    unified.liveness === "dead"
      ? "companion vault not initialized or no scan recorded; run aperture start"
      : !unified.vaultConsistent
        ? "companion ledger inconsistent; run aperture replay"
        : missing.length
          ? "review missing pipes or run aperture scan"
          : "no action required";
  const gate = {
    epoch: control.epoch ?? unified.latestScan.epoch ?? 0,
    revoked: [...(control.revoked ?? [])],
    policy_source: resolvedPolicy.source,
  };
  const receiptSummary = summarizeReceipts(companion);
  const receiptBackoff = computeReceiptBackoff(receiptSummary);
  console.log(JSON.stringify({
    operation: "check",
    liveness: unified.liveness,
    p0_mode: p0Mode,
    p0_session: p0SessionFact(p0Mode, segments),
    memory_backend: memoryBackend,
    gate,
    degraded: unified.capability.degraded,
    missing,
    business_git: businessGit,
    vault_commit: unified.vaultReplay?.commit ?? null,
    vault_git_consistent: unified.vaultConsistent,
    muted_nudges: mutedNudges,
    receipt_summary: receiptSummary,
    receipt_backoff: receiptBackoff,
    capability: unified.capability,
    next_step: nextStep,
    ...gateCheck(createGate({ epoch: gate.epoch, revoked: gate.revoked.length > 0 }), {
      toolCalls: 0,
      action: false,
    }),
    side_effects_performed: [],
    watcher: {
      mode: watcher.mode,
      status: watcher.status,
      liveness: watcher.liveness,
      lease_id: watcher.lease_id,
      pid: watcher.pid,
      ttl_left: watcher.ttl_left,
      ttl_left_ms: watcher.ttl_left_ms,
      plugins: watcher.plugins,
      ticks: watcher.ticks,
      journal_entries: watcher.journal_entries,
      last_changed: watcher.last_changed,
      drift_ledger_entries: watcher.drift_ledger_entries,
      last_drift: watcher.last_drift,
      runtime_receipts: watcher.runtime_receipts,
      last_runtime_receipt: watcher.last_runtime_receipt,
    },
  }));
}

export function runIngestHookCommand({ business, companion }) {
  runIngestHook({ companion, output: null })
    .then((records) => {
      let commitInfo;
      try {
        commitInfo = commitCompanion({ business, companion, message: "companion ingest-hook" });
      } catch {
        commitInfo = {
          commit: null,
          capability: { capability: "degraded", degraded: true, git: "unavailable", missing_pipes: [] },
        };
      }
      for (const record of records) {
        console.log(canonicalJson({ ...record, commit: commitInfo.commit, capability: commitInfo.capability }));
      }
    })
    .catch(() => {
      process.exitCode = 0;
    });
}

export function runViewCommand({ opts, business, companion, resolvedPolicy }) {
  const lens = opts.lens ?? "warm";
  const mode = opts.mode ?? "default";
  const maxTokens = Number.isInteger(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : 320;
  const state = rawView({ companion });
  const scanResult = readLatestScan(companion);
  const seenHashes = loadSeenHashes(companion);
  const projection = projectFrame({ scanResult, state, lens, mode, seenHashes, maxTokens });
  if (opts.markSeen && projection.seen_candidates.length > 0) {
    recordSeenHashes(companion, projection.seen_candidates);
  }
  if (opts.json) {
    console.log(JSON.stringify({
      ...projection,
      business_root: business,
      companion_root: companion,
      policy_source: resolvedPolicy.source,
    }, null, 2));
    return;
  }
  console.log(renderTextFrame(projection));
}

export function runOpenCommand({ opts, business, companion }) {
  if (opts.list || opts.query || (opts.session && !opts.frameHash && !opts.positionals[0])) {
    const query = opts.query ? String(opts.query).trim().toLowerCase() : null;
    const terms = query ? [...new Set(query.split(/\s+/).filter(Boolean))] : [];
    const matches = readIngestSegments(companion)
      .filter((record) => !opts.session || record.session_id === opts.session)
      .map((record) => {
        if (terms.length === 0) return { record, score: 1 };
        const hay = JSON.stringify(record).toLowerCase();
        const hitScore = hay.includes(query)
          ? terms.length + 1
          : terms.reduce((sum, term) => sum + (hay.includes(term) ? 1 : 0), 0);
        return { record, score: hitScore };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.record);
    console.log(JSON.stringify({
      operation: "open",
      mode: "search",
      count: matches.length,
      segments: matches.map((record) => ({
        segment_id: record.segment_id,
        session_id: record.session_id,
        status: record.status,
        reason: record.reason ?? null,
        preview: (() => {
          const raw = record.summary ?? record.normalized ?? "";
          return (typeof raw === "string" ? raw : canonicalJson(raw)).slice(0, 80);
        })(),
        open: `aperture open ${record.segment_id}`,
      })),
    }, null, 2));
    return;
  }
  const targetRef = opts.frameHash ?? opts.positionals[0];
  const resolved = resolveFrameHash(companion, targetRef);
  const openControl = fs.existsSync(companion) ? loadControl(companion) : { epoch: 0, revoked: new Set() };
  const fallbackDoorplate = makeDoorplate({
    ref: targetRef,
    scope: opts.scope ?? null,
    epoch: Number.isInteger(opts.epoch) ? opts.epoch : openControl.epoch ?? 0,
    receipt: sha256({ event: "open", ref: targetRef }),
    hash: targetRef,
    source: { kind: resolved.kind, ref: targetRef },
  });
  const doorplate = resolveDoorplate(companion, targetRef, {
    scope: opts.scope ?? null,
    revoked: openControl.revoked,
    fallback: fallbackDoorplate,
  });
  if (doorplate?.status !== "active") {
    console.log(JSON.stringify({
      operation: "open", ref: targetRef, status: doorplate?.status ?? "not_found", doorplate,
    }, null, 2));
    return;
  }
  if (opts.recordReceipt) {
    appendReceipt(companion, { event: "opened", ref: targetRef, session_id: opts.session ?? null });
    commitCompanion({ business, companion, message: "companion open receipt" });
  }
  if (resolved.kind === "projection") {
    if (opts.json) {
      console.log(JSON.stringify({
        operation: "open", kind: "projection", ref: targetRef, text: resolved.projection, doorplate,
      }, null, 2));
    } else {
      console.log(resolved.projection);
    }
    return;
  }
  if (resolved.kind === "segment") {
    console.log(JSON.stringify({
      operation: "open", kind: "segment", doorplate, ...compactSegmentRecord(resolved.segment),
    }, null, 2));
    return;
  }
  if (resolved.kind === "evidence") {
    console.log(JSON.stringify({ operation: "open", kind: "evidence", doorplate, ...resolved.item }, null, 2));
    return;
  }
  const out = openFrame({
    companion,
    frameHash: resolved.frameHash,
    scope: opts.scope ?? null,
    epoch: Number.isInteger(opts.epoch) ? opts.epoch : null,
    trust: opts.trust ?? null,
  });
  console.log(JSON.stringify({ ...out, doorplate }, null, 2));
}
