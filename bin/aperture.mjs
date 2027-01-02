#!/usr/bin/env node
// Zero-config unified CLI facade for aperture-context-runtime.
import path from "node:path";
import { runNav } from "../nav.mjs";
import { defaultVaultDir, parseArgs, printHelp, readReleaseVersion, resolvePolicy } from "../cli/args.mjs";
import { runGenericCommand } from "../cli/generic-cmd.mjs";
import { runDecisionCommand } from "../cli/decision-cmd.mjs";
import { runVaultCommand } from "../cli/vault-cmd.mjs";
import {
  runCheckCommand,
  runIngestHookCommand,
  runOpenCommand,
  runStartCommand,
  runViewCommand,
} from "../cli/start-check-cmd.mjs";
import {
  runCompanionOpsCommand,
  runPluginCommand,
  runProbeCommand,
  runWatchCommand,
} from "../cli/ops-cmd.mjs";

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 1 && rawArgs[0] === "--version") {
    console.log(readReleaseVersion());
    return;
  }
  if (!rawArgs.length || rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
    printHelp();
    return;
  }
  const opts = parseArgs(rawArgs);
  const cmd = opts.positionals.shift();
  if (!cmd || cmd === "help" || opts.help) {
    printHelp();
    return;
  }
  if (cmd === "nav") {
    await runNav({ json: opts.json, business: opts.business ?? null, companion: opts.companion ?? null });
    return;
  }

  const business = opts.business ? path.resolve(opts.business) : process.cwd();
  const companion = opts.companion ? path.resolve(opts.companion) : defaultVaultDir(business);
  const resolvedPolicy = resolvePolicy(opts.policy, companion, business);
  const shared = {
    ...opts,
    business,
    companion,
    ...(resolvedPolicy.policy ? { policy: resolvedPolicy.policy } : {}),
  };
  const ctx = { opts, business, companion, resolvedPolicy, shared };

  if (runGenericCommand(cmd, opts, business, companion)) return;
  if (runDecisionCommand(cmd, opts)) return;
  if (cmd === "vault") { runVaultCommand(opts.positionals.shift(), opts); return; }
  if (cmd === "watch") { await runWatchCommand(ctx); return; }
  if (cmd === "plugin") { runPluginCommand(ctx); return; }
  if (cmd === "probe") { await runProbeCommand(ctx); return; }
  if (cmd === "start") { await runStartCommand(ctx); return; }
  if (cmd === "check") { runCheckCommand(ctx); return; }
  if (cmd === "ingest-hook") { runIngestHookCommand(ctx); return; }
  if (cmd === "view") { runViewCommand(ctx); return; }
  if (cmd === "open") { runOpenCommand(ctx); return; }
  if (runCompanionOpsCommand(cmd, ctx)) return;

  throw new Error(`unknown command: ${cmd}`);
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
