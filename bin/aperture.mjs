#!/usr/bin/env node
// Zero-config unified CLI facade for aperture-context-runtime.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, planWithoutSideEffects, profileHost, sha256 } from "../contracts.mjs";
import {
  approve,
  commitCompanion,
  init,
  openFrame,
  plan,
  replay,
  revoke,
  scan,
  sync,
  view as rawView,
} from "../m1-5-companion.mjs";
import { POLICY_FILENAME, defaultPolicy, isSensitiveTarget, loadControl } from "../m2-policy.mjs";
import { runIngestHook } from "../ingest-hook.mjs";
import { runP0Session } from "../pipes/p0-session.mjs";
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
import {
  approvePlugin,
  discoverPluginManifests,
  findPlugin,
  invokePlugin,
  isMemoryProbeManifest,
  memoryBackendFact,
  MEMORY_TRIGGERS,
  PluginLoader,
  pluginList,
  pluginPlan,
  probeMemoryBackend,
  revokePlugin,
} from "../plugins.mjs";
import { runDetached, vaultGcPlan, watchStart, watchStatus, watchStop, watchTick } from "../watch.mjs";
import { runNav } from "../nav.mjs";
import {
  appendDoorplate,
  appendRuntimeReceipt,
  makeDoorplate,
  resolveDoorplate,
} from "../reality-layer.mjs";

function defaultVaultRoot() {
  const base = process.env.APERTURE_HOME
    ? path.resolve(process.env.APERTURE_HOME)
    : path.join(os.homedir(), ".aperture");
  return path.join(base, "vaults");
}

function defaultVaultDir(businessDir) {
  const key = sha256(path.resolve(businessDir)).slice(0, 12);
  return path.join(defaultVaultRoot(), key);
}

function computeReceiptBackoff(summary) {
  const delivered = Number(summary?.delivered ?? 0);
  const opened = Number(summary?.opened ?? 0);
  const active = delivered >= 5 && opened === 0;
  return {
    active,
    reason: active ? "high-delivered-zero-opened" : "normal",
    delivered,
    opened,
    threshold: 5,
  };
}

function readReleaseVersion() {
  const packageFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const versionFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "VERSION.md");
  const packageVersion = JSON.parse(fs.readFileSync(packageFile, "utf8")).version;
  const versionFileValue = fs.readFileSync(versionFile, "utf8").trim();
  if (!packageVersion || packageVersion !== versionFileValue) {
    throw new Error("version metadata mismatch between package.json and VERSION.md");
  }
  return packageVersion;
}

const AVAILABLE_COMPONENT = {
  id: "aperture",
  mode: "on-demand",
  commands: ["open --query <kw>", "check", "start --after-compact", "plugin list"],
  when_to_use:
    "Call only when context is needed after compaction, drift, or before a critical write. " +
    "It is not a per-turn check-in.",
  when_to_skip: "short single-file static sprints with a fast deterministic local check",
};

function componentHintLine(liveness) {
  const degraded = liveness === "degraded" ? " · degraded: local open/check still available" : "";
  return "[COMPONENT] aperture on-demand: open --query <kw> (then open <id> --record-receipt if needed)" + degraded;
}

function resolvePolicy(explicitPolicy, companionDir, businessDir) {
  if (explicitPolicy) {
    return { policy: path.resolve(explicitPolicy), source: "explicit" };
  }
  const inCompanion = path.join(companionDir, POLICY_FILENAME);
  if (fs.existsSync(inCompanion)) {
    return { policy: inCompanion, source: "companion" };
  }
  const inBusiness = path.join(businessDir, POLICY_FILENAME);
  if (fs.existsSync(inBusiness)) {
    return { policy: inBusiness, source: "business" };
  }
  return { policy: null, source: "default-readonly" };
}

function readLatestScan(companionDir) {
  const logFile = path.join(companionDir, "companion.log.jsonl");
  if (!fs.existsSync(logFile)) return null;
  const lines = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const record = JSON.parse(lines[i]);
      if (record && record.operation === "scan") return record;
    } catch {
      // skip malformed log lines
    }
  }
  return null;
}

function resolveFrameHash(companionDir, ref) {
  if (!ref || typeof ref !== "string") throw new Error("frame hash is required");
  const projectionFile = path.join(companionDir, "projections.jsonl");
  if (fs.existsSync(projectionFile)) {
    for (const line of fs.readFileSync(projectionFile, "utf8").split(/\r?\n/).filter(Boolean)) {
      const record = JSON.parse(line);
      if (record.ref === ref) return { kind: "projection", projection: record.projection };
      if (record.segment_id === ref) return { kind: "segment", segment: record };
    }
  }
  const ingestFile = path.join(companionDir, "ingest-hook.jsonl");
  if (fs.existsSync(ingestFile)) {
    let match = null;
    for (const line of fs.readFileSync(ingestFile, "utf8").split(/\r?\n/).filter(Boolean)) {
      const record = JSON.parse(line);
      if (record.segment_id === ref) {
        match = record;
      } else if (!match && (record.raw_hash === ref || record.normalized_hash === ref)) {
        match = record;
      }
    }
    if (match) return { kind: "segment", segment: match };
  }
  const framesFile = path.join(companionDir, "frames.jsonl");
  if (fs.existsSync(framesFile)) {
    const lines = fs.readFileSync(framesFile, "utf8").split(/\r?\n/).filter(Boolean);
    const exact = [];
    const prefix = [];
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.frame_hash === ref) exact.push(frame.frame_hash);
      else if (typeof frame.frame_hash === "string" && frame.frame_hash.startsWith(ref)) {
        prefix.push(frame.frame_hash);
      }
    }
    if (exact.length > 0) return { kind: "frame", frameHash: exact[0] };
    const unique = [...new Set(prefix)];
    if (unique.length === 1) return { kind: "frame", frameHash: unique[0] };
    if (unique.length > 1) throw new Error(`ambiguous frame hash prefix: ${ref}`);
  }
  const latestScan = readLatestScan(companionDir);
  const evidence = Array.isArray(latestScan?.evidence) ? latestScan.evidence : [];
  const evExact = evidence.filter((item) => item.content_hash === ref);
  if (evExact.length > 0) return { kind: "evidence", item: evExact[0] };
  const evPrefix = evidence.filter(
    (item) => typeof item.content_hash === "string" && item.content_hash.startsWith(ref),
  );
  const uniqueHashes = [...new Set(evPrefix.map((item) => item.content_hash))];
  if (uniqueHashes.length === 1) return { kind: "evidence", item: evPrefix[0] };
  if (uniqueHashes.length > 1) throw new Error(`ambiguous evidence hash prefix: ${ref}`);
  throw new Error("frame or evidence not found");
}

function buildReadonlyPolicyPreview(businessDir) {
  return defaultPolicy({
    allow_dirs: [path.resolve(businessDir)],
    allow_endpoints: [],
    max_privilege: "P1",
    pipes: ["p1", "p3", "p5"],
    fork_guard: { allow_self_fork: false },
  });
}

function printHelp() {
  const lines = [
    "aperture - zero-config local-first context runtime CLI",
    "",
    "Usage: aperture <command> [options]   (short alias: oc)",
    "  --version                     Print the release version",
    "  --help                        Show grouped help",
    "  oc                            Short alias for aperture (same binary and flags)",
    "",
    "Start here (read-only by default):",
    "  1. Start & check",
    "     start --json              Zero-config read-only start summary (HUD / Start Page)",
    "     check                     Side-effect-free gate & liveness check",
    "     doctor                    Probe host capabilities (read-only)",
    "     Example: aperture start --json",
    "",
    "  2. Memory probe & pointers",
    "     probe --query <text>      Read-only memory probe [--trigger cross_day|novel_term|conflict]",
    "          [--budget-ms <n>] [--max-packets <n>] [--full] [--json] [--record-receipt]",
    "     probe --full              Expand clipped pointer lines (bounded by safety cap)",
    "     open <ref>                Expand a frame, segment, or pointer (--list|--session|--query)",
    "     Example: aperture probe --query \"decision\" --full",
    "",
    "  3. Plugins & approval",
    "     plugin list [--json]      List registered external plugins (read-only)",
    "     plugin plan <id>          Create a plugin approval plan with bound fields",
    "     plugin approve <id> --plan-hash <hash>  Approve a plugin plan",
    "     plugin revoke <id>        Revoke plugin approval [--reason ...]",
    "     Example: aperture plugin list --json",
    "",
    "  4. Lease & read-only inventory",
    "     watch start|tick|status|stop  Autonomous lease bookkeeping (hook tick default; optional --detached)",
    "     vault gc --plan [--vault-root] Audit orphan/incomplete vaults and stale watch leases (read-only)",
    "     uninstall --plan          List companion vault/hook cleanup plan (read-only)",
    "     nav                       Interactive read-only menu (non-TTY guidance; --json catalog)",
    "     Example: aperture nav --json",
    "",
    "More commands:",
    "  start [--json] [--mode default|focus_only|breath] [--after-compact] [--deep-call] [--force]",
    "       [--expires-at <ISO>]     Set an explicit doorplate expiry (open reports expired)",
    "  ingest-hook                   Ingest SessionStart/PreCompact JSONL from stdin",
    "  init                          Initialize isolated companion vault",
    "  scan                          Run allowed local pipes and log snapshot",
    "  view [--lens warm|cold]       Project minimal text frame (read-only)",
    "       [--mode default|focus_only|breath] [--max-tokens <n>] [--mark-seen] [--json]",
    "  open <frame_hash>             Expand a frame by full hash or unique prefix",
    "       [--list] [--session <id>] [--query <kw>] [--record-receipt]",
    "  plan                          Create a policy approval plan",
    "  approve --plan-hash <hash>    Approve a pending policy plan [--save]",
    "  revoke --target <id>          Revoke a policy, plan, or instance [--reason ...]",
    "  sync --input <file>           Sync a scoped frame into the companion vault",
    "  replay                        Verify and replay companion state (read-only)",
    "  plugin test <id> [--json]     Exercise one registered plugin (read-only)",
    "  plugin plan|approve|revoke <id>  Manage plugin approval (--plan-hash on approve)",
    "",
    "Zero-config defaults:",
    "  --business   defaults to current working directory",
    "  --companion  defaults to $APERTURE_HOME/vaults/<hash12> (~/.aperture/...)",
    "  --policy     searches explicit -> companion -> business -> default-readonly",
  ];
  console.log(lines.join("\n"));
}

function parseArgs(argv) {
  const opts = { positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--business") opts.business = argv[++i];
    else if (arg === "--companion") opts.companion = argv[++i];
    else if (arg === "--policy") opts.policy = argv[++i];
    else if (arg === "--lens") opts.lens = argv[++i];
    else if (arg === "--mode") opts.mode = argv[++i];
    else if (arg === "--max-tokens") opts.maxTokens = Number(argv[++i]);
    else if (arg === "--budget-ms") opts.budgetMs = Number(argv[++i]);
    else if (arg === "--mark-seen") opts.markSeen = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--frame") opts.frameHash = argv[++i];
    else if (arg === "--input") opts.input = argv[++i];
    else if (arg === "--disable-pipe") (opts.disablePipe ??= []).push(argv[++i]);
    else if (arg === "--agent") opts.agent = argv[++i];
    else if (arg === "--instance") opts.instance = argv[++i];
    else if (arg === "--task") opts.task = argv[++i];
    else if (arg === "--session") opts.session = argv[++i];
    else if (arg === "--scope") opts.scope = argv[++i];
    else if (arg === "--epoch") opts.epoch = Number(argv[++i]);
    else if (arg === "--trust") opts.trust = argv[++i];
    else if (arg === "--p0-input") opts.p0Input = argv[++i];
    else if (arg === "--p1-file") (opts.p1Files ??= []).push(argv[++i]);
    else if (arg === "--p2-archive") (opts.p2Archives ??= []).push(argv[++i]);
    else if (arg === "--p3-baseline") opts.p3Baseline = argv[++i];
    else if (arg === "--p4-shared-dir") opts.p4SharedDir = argv[++i];
    else if (arg === "--p4-roster") opts.p4Roster = argv[++i];
    else if (arg === "--p5-pins") opts.p5Pins = argv[++i];
    else if (arg === "--plan-hash") opts.planHash = argv[++i];
    else if (arg === "--save") opts.save = true;
    else if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--reason") opts.reason = argv[++i];
    else if (arg === "--list") opts.list = true;
    else if (arg === "--query") opts.query = argv[++i];
    else if (arg === "--trigger") opts.trigger = argv[++i];
    else if (arg === "--max-packets") opts.maxPackets = Number(argv[++i]);
    else if (arg === "--full") opts.full = true;
    else if (arg === "--after-compact") opts.afterCompact = true;
    else if (arg === "--deep-call") opts.deepCall = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--mute-nudge") (opts.muteNudge ??= []).push(argv[++i]);
    else if (arg === "--unmute-nudge") (opts.unmuteNudge ??= []).push(argv[++i]);
    else if (arg === "--plan") opts.plan = true;
    else if (arg === "--detached") opts.detached = true;
    else if (arg === "--ttl") opts.ttl = argv[++i];
    else if (arg === "--idle-ttl") opts.idleTtl = argv[++i];
    else if (arg === "--until-pid") opts.untilPid = Number(argv[++i]);
    else if (arg === "--interval-ms") opts.intervalMs = Number(argv[++i]);
    else if (arg === "--expires-at") opts.expiresAt = argv[++i];
    else if (arg === "--plugins") {
      opts.plugins = String(argv[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    }
    else if (arg === "--vault-root") opts.vaultRoot = argv[++i];
    else if (arg === "--record-receipt") opts.recordReceipt = true;
    else if (!arg.startsWith("-")) opts.positionals.push(arg);
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}

function mergeCapability(scanCap, commitCap) {
  const missing = [...new Set([...(scanCap?.missing_pipes ?? []), ...(commitCap?.missing_pipes ?? [])])];
  const gitOk = (scanCap?.git ?? "available") === "available" && (commitCap?.git ?? "available") === "available";
  const degraded = Boolean(scanCap?.degraded) || Boolean(commitCap?.degraded) || missing.length > 0 || !gitOk;
  return {
    capability: degraded ? "degraded" : "full",
    degraded,
    git: gitOk ? "available" : "unavailable",
    missing_pipes: missing,
  };
}

function readUnifiedCapability(companion, commitCap = null) {
  const latestScan = readLatestScan(companion) ?? {};
  const hasScan = Boolean(latestScan.operation === "scan");
  const vaultReplay = fs.existsSync(companion) ? replay({ companion }) : null;
  const vaultConsistent = vaultReplay ? Boolean(vaultReplay.git_consistent) : false;
  const scanCap = latestScan.capability ?? { capability: "unknown", degraded: true, missing_pipes: [] };
  const merged = mergeCapability(scanCap, commitCap);
  if (vaultReplay && !vaultConsistent && !merged.missing_pipes.includes("companion_ledger_uncommitted_or_invalid")) {
    merged.missing_pipes.push("companion_ledger_uncommitted_or_invalid");
    merged.degraded = true;
    merged.capability = "degraded";
  }
  const liveness =
    !fs.existsSync(companion) || (!hasScan && !vaultReplay) ? "dead" : merged.degraded ? "degraded" : "alive";
  return { latestScan, vaultReplay, vaultConsistent, capability: merged, liveness };
}

function markerPathForSession(companion, session) {
  if (!session) return path.join(companion, "start.last");
  const safe = String(session)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 48);
  return path.join(companion, `start.${safe || "default"}.last`);
}

function dedupeSegments(records) {
  const out = [];
  const indexById = new Map();
  for (const record of records) {
    const id = record?.segment_id;
    if (typeof id !== "string" || !id) {
      out.push(record);
      continue;
    }
    if (indexById.has(id)) {
      out[indexById.get(id)] = record;
    } else {
      indexById.set(id, out.length);
      out.push(record);
    }
  }
  return out;
}

function compactSegmentRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  const out = { ...record };
  if (
    out.summary !== undefined &&
    out.normalized !== undefined &&
    canonicalJson(out.summary) === canonicalJson(out.normalized)
  ) {
    delete out.summary;
  }
  return out;
}

function readIngestSegments(companion) {
  const ingestFile = path.join(companion, "ingest-hook.jsonl");
  if (!fs.existsSync(ingestFile)) return [];
  const records = fs
    .readFileSync(ingestFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return dedupeSegments(records);
}

function readWatchDeltas(companion) {
  const file = path.join(companion, "watch-journal.jsonl");
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const marker = path.join(companion, "watch.start-journal.last");
  const prior = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8").trim()) || 0 : 0;
  const records = lines.slice(prior).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
  fs.writeFileSync(marker, String(lines.length) + "\n", "utf8");
  return records;
}

function watchDeltaLine(delta) {
  const files = [...(delta.changed_files ?? []), ...(delta.removed_files ?? [])];
  const plugins = (delta.plugin_deltas ?? []).map((item) => item.plugin);
  return "[WATCH] changed_files=" + (files.join(",") || "none") +
    " plugin_deltas=" + (plugins.join(",") || "none");
}

function buildP0LocalFallback(
  segments,
  { session = null, afterCompact = false, deepCall = false, mode = "default", epoch = 0 } = {},
) {
  const okSegments = segments.filter((record) => record && record.status === "ok" && record.segment_id);
  if (!okSegments.length) return { mode: "missing", evidence: [] };
  if (mode === "breath" && !afterCompact && !deepCall) {
    return { mode: "local-segments-fallback", evidence: [] };
  }
  const assertions = okSegments.slice(-8).map((record) => ({
    id: record.segment_id,
    status: "asserted",
    scope: "public",
    trust: "ring1_workspace",
    epoch,
    content_hash: record.normalized_hash ?? record.raw_hash ?? null,
    anchor: true,
  }));
  const env = runP0Session({
    input: {
      session_id: session ?? okSegments[okSegments.length - 1].session_id ?? "local",
      compacted: Boolean(afterCompact),
      epoch,
      assertions,
    },
  });
  const proposals = (Array.isArray(env.items) ? env.items : [])
    .filter((item) => item.kind === "echo_proposal" || item.kind === "refute_proposal")
    .map((item) => ({
      pipe: "p0",
      kind: item.kind,
      content_hash: item.content_hash,
      status: "degraded",
      trust: "ring1_workspace",
      source: "local-segments-fallback",
      summary:
        `p0 fallback (${(item.reasons ?? []).join(",") || "local"}): ` +
        `${okSegments.length} ok segment(s), focus=${(item.focus ?? []).map((f) => f.id).join(",")}`,
    }));
  return { mode: "local-segments-fallback", evidence: proposals };
}

function defaultDisabledForScan(opts, hasPolicy) {
  const disabled = [...(opts.disablePipe ?? [])];
  if (hasPolicy) return disabled;
  if (!opts.p0Input && !disabled.includes("p0")) disabled.push("p0");
  if (!opts.p2Archives?.length && !disabled.includes("p2")) disabled.push("p2");
  if (!opts.p4SharedDir && !opts.p4Roster && !disabled.includes("p4")) disabled.push("p4");
  return disabled;
}

async function runAutoPlugins({ business, companion, session = null, epoch = 0, budgetMs = 2000 } = {}) {
  const records = discoverPluginManifests({ businessDir: business, companionDir: companion });
  const loader = new PluginLoader({ companionDir: companion });
  const evidence = [];
  try {
    for (const record of records) {
      if (record.error || !record.manifest) continue;
      const manifest = record.manifest;
      if (isMemoryProbeManifest(manifest)) continue;
      const request = {
        business_dir: business,
        session_id: session ?? "start",
        since_epoch: epoch,
        budget_ms: budgetMs,
        scope: manifest.scope ?? "scope:session",
      };
      let result;
      try {
        result = await loader.invoke(manifest, request);
      } catch (error) {
        if (manifest.side_effect === "none" && manifest.transport.kind !== "local-http") continue;
        result = {
          packets: [{ kind: "absence", status: "degraded", message: "[ABSENCE] degraded", reason: error.message }],
          proposals: [],
        };
      }
      for (const packet of result.packets ?? []) {
        evidence.push({
          ...packet,
          pipe: `plugin:${manifest.id}`,
          kind: packet.kind ?? "plugin_packet",
          content_hash: packet.content_hash ?? sha256(packet),
          summary: packet.summary ?? packet.message ?? null,
          source: manifest.id,
        });
      }
      for (const proposal of result.proposals ?? []) {
        evidence.push({
          ...proposal,
          pipe: `advisor:${manifest.id}`,
          kind: proposal.kind ?? proposal.type ?? "nudge",
          content_hash: proposal.content_hash ?? sha256(proposal),
          summary: proposal.summary ?? proposal.message ?? null,
          source: manifest.id,
        });
      }
    }
  } finally {
    loader.close();
  }
  return evidence;
}

function p0SessionFact(mode, segments, extra = {}) {
  const okSegments = segments.filter((record) => record && record.status === "ok");
  const blockedSegments = segments.filter((record) => record && record.status === "blocked");
  return {
    mode,
    segments: segments.length,
    ok_segments: okSegments.length,
    blocked_segments: blockedSegments.length,
    ...extra,
  };
}

function readMemoryBackendFact(businessDir, companionDir, control) {
  const fact = memoryBackendFact({ businessDir, companionDir });
  const revoked = control?.revoked instanceof Set ? control.revoked : new Set(control?.revoked ?? []);
  for (const provider of fact.providers) {
    if (!revoked.has(provider.id)) continue;
    provider.approved = false;
    provider.status = "revoked";
  }
  const approved = fact.providers.filter((item) => item.approved).map((item) => item.id);
  fact.approved = approved;
  fact.approved_providers = approved;
  if (!approved.length && fact.providers.some((item) => item.status === "revoked")) fact.state = "revoked";
  return fact;
}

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

  if (cmd === "vault") {
    const subcommand = opts.positionals.shift();
    if (subcommand === "gc") {
      if (!opts.plan) throw new Error("vault gc currently supports read-only --plan only");
      const out = vaultGcPlan({ vaultRoot: opts.vaultRoot ?? defaultVaultRoot() });
      console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
      return;
    }
    throw new Error("vault supports gc --plan");
  }

  if (cmd === "watch") {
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

  if (cmd === "plugin") {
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

  if (cmd === "probe") {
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
    return;
  }

  if (cmd === "start") {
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
    if (opts.unmuteNudge?.length) {
      nudgeState.gate.last_nudge_at = -Infinity;
    }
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
    // The user-facing Ref is derived from rendered content, excluding volatile receipts.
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
      const commitInfo = commitCompanion({
        business,
        companion,
        message: "companion start quiet check",
      });
      const unified = readUnifiedCapability(companion, commitInfo.capability);
      const quietControl = fs.existsSync(companion)
        ? loadControl(companion)
        : { epoch: 0, revoked: new Set(), lastApproval: null };
      const memoryBackend = readMemoryBackendFact(business, companion, quietControl);
      const quietLine = `无变化 · Ref ${ref} · 门牌 ${segments.length} 条 (ok=${okCount}, blocked=${blockedCount})`;
      if (opts.json) {
        console.log(
          JSON.stringify({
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
          }),
        );
      } else {
        console.log(quietLine);
      }
      return;
    }
    fs.appendFileSync(
      path.join(companion, "projections.jsonl"),
      JSON.stringify({ ref, projection: fullProjectionText }) + "\n",
    );
    appendReceipt(companion, {
      event: "delivered",
      ref,
      session_id: opts.session ?? null,
      reason: deliveryReason,
    });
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
      console.log(
        JSON.stringify({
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
        }),
      );
      return;
    }
    console.log(lines.join("\n"));
    return;
  }

  if (cmd === "check") {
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
    console.log(
      JSON.stringify({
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
      }),
    );
    return;
  }

  if (cmd === "ingest-hook") {
    runIngestHook({ companion, output: null })
      .then((records) => {
        const commitInfo = commitCompanion({
          business,
          companion,
          message: "companion ingest-hook",
        });
        for (const record of records) {
          console.log(
            canonicalJson({
              ...record,
              commit: commitInfo.commit,
              capability: commitInfo.capability,
            }),
          );
        }
      })
      .catch(() => {
        process.exitCode = 0;
      });
    return;
  }

  if (cmd === "init") {
    const out = init({ business, companion });
    out.policy_source = resolvedPolicy.source;
    if (!resolvedPolicy.policy) {
      out.policy = "default-readonly";
      out.policy_preview = buildReadonlyPolicyPreview(business);
      out.signing_hint = "Run plan to stage a candidate, then approve --plan-hash <hash> --save to activate.";
    }
    console.log(JSON.stringify(out, null, 2));
    return;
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
    return;
  }

  if (cmd === "view") {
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
      console.log(
        JSON.stringify(
          {
            ...projection,
            business_root: business,
            companion_root: companion,
            policy_source: resolvedPolicy.source,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(renderTextFrame(projection));
    return;
  }

  if (cmd === "open") {
    if (opts.list || opts.query || (opts.session && !opts.frameHash && !opts.positionals[0])) {
      const query = opts.query ? String(opts.query).trim().toLowerCase() : null;
      const terms = query ? [...new Set(query.split(/\s+/).filter(Boolean))] : [];
      const matches = readIngestSegments(companion)
        .filter((record) => !opts.session || record.session_id === opts.session)
        .map((record) => {
          if (terms.length === 0) return { record, score: 1 };
          const hay = JSON.stringify(record).toLowerCase();
          const score = hay.includes(query)
            ? terms.length + 1
            : terms.reduce((sum, term) => sum + (hay.includes(term) ? 1 : 0), 0);
          return { record, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.record);
      console.log(
        JSON.stringify(
          {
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
          },
          null,
          2,
        ),
      );
      return;
    }
    const targetRef = opts.frameHash ?? opts.positionals[0];
    const resolved = resolveFrameHash(companion, targetRef);
    const openControl = fs.existsSync(companion)
      ? loadControl(companion)
      : { epoch: 0, revoked: new Set() };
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
      const out = { operation: "open", ref: targetRef, status: doorplate?.status ?? "not_found", doorplate };
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (opts.recordReceipt) {
      appendReceipt(companion, { event: "opened", ref: targetRef, session_id: opts.session ?? null });
      commitCompanion({ business, companion, message: "companion open receipt" });
    }
    if (resolved.kind === "projection") {
      if (opts.json) {
        console.log(
          JSON.stringify(
            { operation: "open", kind: "projection", ref: targetRef, text: resolved.projection, doorplate },
            null,
            2,
          ),
        );
      } else {
        console.log(resolved.projection);
      }
      return;
    }
    if (resolved.kind === "segment") {
      console.log(JSON.stringify({
        operation: "open",
        kind: "segment",
        doorplate,
        ...compactSegmentRecord(resolved.segment),
      }, null, 2));
      return;
    }
    if (resolved.kind === "evidence") {
      console.log(
        JSON.stringify(
          {
            operation: "open",
            kind: "evidence",
            doorplate,
            ...resolved.item,
          },
          null,
          2,
        ),
      );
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
    return;
  }

  if (cmd === "plan") {
    if (!resolvedPolicy.policy) {
      const preview = buildReadonlyPolicyPreview(business);
      fs.mkdirSync(companion, { recursive: true });
      const candidateFile = path.join(companion, "policy.candidate.json");
      fs.writeFileSync(candidateFile, JSON.stringify(preview, null, 2) + "\n", "utf8");
      console.log(
        JSON.stringify(
          {
            ...plan({ companion, policy: candidateFile }),
            candidate_policy: candidateFile,
            policy_source: "default-readonly",
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      JSON.stringify(
        {
          ...plan({ companion, policy: resolvedPolicy.policy }),
          policy_source: resolvedPolicy.source,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "approve") {
    console.log(
      JSON.stringify(
        approve({
          companion,
          planHash: opts.planHash,
          save: Boolean(opts.save),
        }),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "revoke") {
    console.log(
      JSON.stringify(
        revoke({
          companion,
          target: opts.target,
          reason: opts.reason ?? "",
        }),
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "sync") {
    console.log(JSON.stringify(sync(shared), null, 2));
    return;
  }

  if (cmd === "replay") {
    const out = replay({ companion });
    out.policy_source = resolvedPolicy.source;
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const envelope = profileHost({ workspace: business });
    const installPlan = planWithoutSideEffects(envelope);
    console.log(
      JSON.stringify(
        {
          schema_version: "adapter-envelope-v0",
          business_root: business,
          companion_root: companion,
          policy_source: resolvedPolicy.source,
          envelope,
          install_plan: installPlan,
          side_effects_performed: [],
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "uninstall") {
    if (!opts.plan) {
      throw new Error("uninstall currently supports read-only --plan only");
    }
    const vaultExists = fs.existsSync(companion);
    const files = vaultExists
      ? fs
          .readdirSync(companion)
          .filter((name) => name !== ".git")
          .map((name) => {
            const full = path.join(companion, name);
            const stat = fs.statSync(full);
            return { name, bytes: stat.isFile() ? stat.size : 0, is_dir: stat.isDirectory() };
          })
      : [];
    const preCommitHook = path.join(business, ".git", "hooks", "pre-commit");
    const hasPreCommit = fs.existsSync(preCommitHook) && fs.readFileSync(preCommitHook, "utf8").includes("aperture");
    console.log(
      JSON.stringify(
        {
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
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`unknown command: ${cmd}`);
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
