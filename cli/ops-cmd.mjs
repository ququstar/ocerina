import fs from "node:fs";
import path from "node:path";
import { planWithoutSideEffects, profileHost } from "../contracts.mjs";
import { inspectTopologyDoctor } from "../topology-doctor.mjs";
import { approve, init, plan, replay, revoke, scan, sync } from "../m1-5-companion.mjs";
import { isSensitiveTarget, loadControl } from "../m2-policy.mjs";
import {
  approvePlugin,
  findPlugin,
  invokePlugin,
  MEMORY_TRIGGERS,
  pluginList,
  pluginPlan,
  probeMemoryBackend,
  revokePlugin,
} from "../plugins.mjs";
import { runDetached, watchStart, watchStatus, watchStop, watchTick } from "../watch.mjs";
import { buildReadonlyPolicyPreview } from "./args.mjs";
import { defaultDisabledForScan } from "./state.mjs";

export async function runWatchCommand({ opts, business, companion, shared }) {
  const subcommand = opts.positionals.shift();
  if (subcommand === "start") {
    if (isSensitiveTarget(business)) throw new Error("policy-denied: sensitive-private-target " + business);
    const out = await watchStart(shared);
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "tick") {
    const out = await watchTick(shared);
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "status") {
    const out = watchStatus(shared);
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "stop") {
    const out = await watchStop(shared);
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "__run") {
    await runDetached(companion, opts.leaseId);
    return;
  }
  throw new Error("watch supports start, tick, status, and stop");
}

export function runPluginCommand({ opts, business, companion }) {
  const subcommand = opts.positionals.shift();
  if (subcommand === "list") {
    const out = {
      operation: "plugin-list",
      plugins: pluginList({ businessDir: business, companionDir: companion }),
      business_files_touched: [],
      side_effects_performed: [],
    };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "test") {
    const id = opts.positionals.shift();
    if (!id) throw new Error("plugin test requires <id>");
    const record = findPlugin(id, { businessDir: business, companionDir: companion });
    const request = {
      business_dir: business,
      session_id: opts.session ?? "plugin-test",
      since_epoch: Number.isFinite(opts.epoch) ? opts.epoch : 0,
      budget_ms: Number.isFinite(opts.budgetMs) ? Math.max(1, opts.budgetMs) : 500,
      scope: opts.scope ?? "scope:session",
    };
    invokePlugin(record.manifest, request, { companionDir: companion })
      .then((result) => {
        const out = {
          operation: "plugin-test",
          id: record.manifest.id,
          manifest: record.manifest,
          result,
          business_files_touched: [],
          side_effects_performed: [],
        };
        console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
      })
      .catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
    return;
  }
  if (subcommand === "plan" || subcommand === "approve" || subcommand === "revoke") {
    const id = opts.positionals.shift();
    if (!id) throw new Error(`plugin ${subcommand} requires <id>`);
    const record = findPlugin(id, { businessDir: business, companionDir: companion });
    let result;
    if (subcommand === "plan") result = pluginPlan(record.manifest, { companionDir: companion });
    else if (subcommand === "approve") {
      result = approvePlugin(record.manifest, {
        companionDir: companion,
        planHash: opts.planHash ?? null,
        reason: opts.reason ?? "",
      });
    } else {
      result = revokePlugin(record.manifest, { companionDir: companion, reason: opts.reason ?? "" });
    }
    console.log(opts.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    return;
  }
  throw new Error("plugin supports list, test, plan, approve, and revoke");
}

export async function runProbeCommand({ opts, business, companion }) {
  const trigger = opts.trigger ?? null;
  if (trigger !== null && !MEMORY_TRIGGERS.includes(trigger)) {
    throw new Error("probe trigger must be cross_day, novel_term, or conflict");
  }
  const control = fs.existsSync(companion)
    ? loadControl(companion)
    : { epoch: 0, revoked: new Set(), lastApproval: null };
  const gateApprovalRevoked = Boolean(control.lastApproval?.revoked);
  const out = await probeMemoryBackend({
    businessDir: business,
    companionDir: companion,
    query: opts.query,
    trigger,
    maxPackets: opts.maxPackets,
    budgetMs: opts.budgetMs,
    full: opts.full === true,
    sessionId: opts.session ?? "probe",
    scope: opts.scope,
    gateEpoch: control.epoch ?? 0,
    sinceEpoch: control.epoch ?? 0,
    gateRevoked: control.revoked ?? new Set(),
    gateApprovalRevoked,
    recordReceipt: opts.recordReceipt === true,
    apertureHome: process.env.APERTURE_HOME ? path.resolve(process.env.APERTURE_HOME) : null,
  });
  console.log(opts.json ? JSON.stringify(out) : out.line);
}

export function runCompanionOpsCommand(cmd, { opts, business, companion, resolvedPolicy, shared }) {
  if (cmd === "init") {
    const out = init({ business, companion });
    out.policy_source = resolvedPolicy.source;
    if (!resolvedPolicy.policy) {
      out.policy = "default-readonly";
      out.policy_preview = buildReadonlyPolicyPreview(business);
      out.signing_hint = "Run plan to stage a candidate, then approve --plan-hash <hash> --save to activate.";
    }
    console.log(JSON.stringify(out, null, 2));
    return true;
  }
  if (cmd === "scan") {
    if (isSensitiveTarget(business)) {
      throw new Error(`policy-denied: sensitive-private-target ${business}`);
    }
    const disablePipe = defaultDisabledForScan(opts, Boolean(resolvedPolicy.policy));
    const out = scan({ ...shared, runPipes: true, disablePipe });
    out.policy_source = resolvedPolicy.source;
    if (!resolvedPolicy.policy) out.policy = "default-readonly";
    console.log(JSON.stringify(out, null, 2));
    return true;
  }
  if (cmd === "plan") {
    if (!resolvedPolicy.policy) {
      const preview = buildReadonlyPolicyPreview(business);
      fs.mkdirSync(companion, { recursive: true });
      const candidateFile = path.join(companion, "policy.candidate.json");
      fs.writeFileSync(candidateFile, JSON.stringify(preview, null, 2) + "\n", "utf8");
      console.log(JSON.stringify({
        ...plan({ companion, policy: candidateFile }),
        candidate_policy: candidateFile,
        policy_source: "default-readonly",
      }, null, 2));
      return true;
    }
    console.log(JSON.stringify({
      ...plan({ companion, policy: resolvedPolicy.policy }),
      policy_source: resolvedPolicy.source,
    }, null, 2));
    return true;
  }
  if (cmd === "approve") {
    console.log(JSON.stringify(approve({ companion, planHash: opts.planHash, save: Boolean(opts.save) }), null, 2));
    return true;
  }
  if (cmd === "revoke") {
    console.log(JSON.stringify(revoke({ companion, target: opts.target, reason: opts.reason ?? "" }), null, 2));
    return true;
  }
  if (cmd === "sync") {
    console.log(JSON.stringify(sync(shared), null, 2));
    return true;
  }
  if (cmd === "replay") {
    const out = replay({ companion });
    out.policy_source = resolvedPolicy.source;
    console.log(JSON.stringify(out, null, 2));
    return true;
  }
  if (cmd === "doctor") {
    const envelope = profileHost({ workspace: business });
    const installPlan = planWithoutSideEffects(envelope);
    const topology = inspectTopologyDoctor({
      businessDir: business,
      companionDir: companion,
      registryPath: opts.registry ?? null,
      specPath: opts.spec ?? null,
    });
    console.log(JSON.stringify({
      schema_version: "adapter-envelope-v0",
      business_root: business,
      companion_root: companion,
      policy_source: resolvedPolicy.source,
      envelope,
      install_plan: installPlan,
      topology,
      side_effects_performed: [],
    }, null, 2));
    if (
      topology.global_status === "impaired"
      || topology.global_status === "corrupt"
      || topology.core_operational === false
      || (opts.strict === true && topology.global_status !== "healthy")
    ) {
      process.exitCode = 1;
    }
    return true;
  }
  if (cmd === "uninstall") {
    if (!opts.plan) throw new Error("uninstall currently supports read-only --plan only");
    const vaultExists = fs.existsSync(companion);
    const files = vaultExists
      ? fs.readdirSync(companion).filter((name) => name !== ".git").map((name) => {
          const full = path.join(companion, name);
          const stat = fs.statSync(full);
          return { name, bytes: stat.isFile() ? stat.size : 0, is_dir: stat.isDirectory() };
        })
      : [];
    const preCommitHook = path.join(business, ".git", "hooks", "pre-commit");
    const hasPreCommit = fs.existsSync(preCommitHook) && fs.readFileSync(preCommitHook, "utf8").includes("aperture");
    console.log(JSON.stringify({
      operation: "uninstall-plan",
      read_only: true,
      business_root: business,
      companion_root: companion,
      vault_exists: vaultExists,
      vault_files: files,
      pre_commit_hook_detected: hasPreCommit ? preCommitHook : null,
      steps: [
        ...(hasPreCommit ? [`remove aperture line from ${preCommitHook}`] : []),
        ...(vaultExists ? [`archive or remove isolated companion vault ${companion}`] : []),
        "remove registered external plugins listed below",
        "remove optional host skill/hook bindings if installed",
      ],
      plugins: pluginList({ businessDir: business, companionDir: companion }),
      watcher: watchStatus({ companion }),
      business_files_touched: [],
      side_effects_performed: [],
    }, null, 2));
    return true;
  }
  return false;
}
