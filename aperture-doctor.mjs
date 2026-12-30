#!/usr/bin/env node
import fs from "node:fs";
import {
  profileHost,
  planWithoutSideEffects,
  canonicalJson,
  replayEnvelope,
  hostAdapterClaim,
  adapterCandidate,
  negotiateAdapters,
} from "./contracts.mjs";

function main(args) {
  const workspaceIndex = args.indexOf("--workspace");
  const workspace = workspaceIndex >= 0 ? args[workspaceIndex + 1] : process.cwd();
  const envelope = profileHost({ workspace });
  const plan = planWithoutSideEffects(envelope);
  const result = { schema_version: "adapter-envelope-v0", envelope, install_plan: plan, side_effects_performed: [] };
  if (args.includes("--negotiate")) {
    const capabilities = envelope.tested_capabilities.map((claim) => ({ ...claim, source: "tested" }));
    const claim = hostAdapterClaim({
      host_id: envelope.host_id,
      harness: "unknown",
      adapter_kind: "cli",
      environment_fingerprint: envelope.environment_fingerprint,
      epoch: 0,
      capabilities,
    });
    const candidate = adapterCandidate({
      candidate_id: `candidate_${envelope.host_id.slice(-16)}`,
      adapter_kind: "cli",
      environment_fingerprint: envelope.environment_fingerprint,
      epoch: 0,
      capabilities: capabilities.map((item) => item.capability),
      source: "tested",
      evidence_refs: capabilities.map((item) => item.evidence_ref),
      permissions: [],
    });
    result.negotiation = negotiateAdapters(claim, [candidate], { planId: plan.plan_id });
  }
  if (args.includes("--out")) {
    if (!args.includes("--allow-write"))
      throw new Error("--out writes a file; add --allow-write to make this side effect explicit");
    const outputIndex = args.indexOf("--out");
    result.side_effects_performed.push({ type: "file.write", path: args[outputIndex + 1] });
    fs.writeFileSync(args[outputIndex + 1], `${canonicalJson(result)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv.includes("--self-test")) {
  const envelope = profileHost({ workspace: process.cwd(), declaredCapabilities: [] });
  const replayed = replayEnvelope(canonicalJson(envelope));
  const plan = planWithoutSideEffects(envelope);
  if (
    replayed.environment_fingerprint !== envelope.environment_fingerprint ||
    plan.side_effects.length !== 0 ||
    plan.permissions.length !== 0 ||
    plan.components.length !== 0
  )
    throw new Error("doctor self-test failed");
  console.log(
    JSON.stringify(
      { ok: true, host_id: envelope.host_id, plan_hash: plan.plan_hash, side_effects_performed: [] },
      null,
      2,
    ),
  );
} else main(process.argv.slice(2));
