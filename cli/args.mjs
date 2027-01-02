import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../contracts.mjs";
import { POLICY_FILENAME, defaultPolicy } from "../m2-policy.mjs";

export function defaultVaultRoot() {
  const base = process.env.APERTURE_HOME
    ? path.resolve(process.env.APERTURE_HOME)
    : path.join(os.homedir(), ".aperture");
  return path.join(base, "vaults");
}

export function defaultVaultDir(businessDir) {
  const key = sha256(path.resolve(businessDir)).slice(0, 12);
  return path.join(defaultVaultRoot(), key);
}

export function readReleaseVersion() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const packageVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const versionFileValue = fs.readFileSync(path.join(root, "VERSION.md"), "utf8").trim();
  if (!packageVersion || packageVersion !== versionFileValue) {
    throw new Error("version metadata mismatch between package.json and VERSION.md");
  }
  return packageVersion;
}

export function resolvePolicy(explicitPolicy, companionDir, businessDir) {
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

export function buildReadonlyPolicyPreview(businessDir) {
  return defaultPolicy({
    allow_dirs: [path.resolve(businessDir)],
    allow_endpoints: [],
    max_privilege: "P1",
    pipes: ["p1", "p3", "p5"],
    fork_guard: { allow_self_fork: false },
  });
}

export function printHelp() {
  const lines = [
    "aperture - zero-config local-first context runtime CLI",
    "",
    "Usage: aperture <command> [options]   (short alias: oc)",
    "  --version                     Print the release version",
    "  --help                        Show grouped help",
    "  oc                            Short alias for aperture (same binary and flags)",
    "  oc f <query>                  Find packets (alias for read-only search)",
    "  oc r <ref>                    Read one packet",
    "  oc x <ref> <ref>              Compare two packets",
    "  oc p <ref>                    Propose a pin (no side effect)",
    "",
    "Start here (read-only by default):",
    "  1. Start & check",
    "     start --json              Zero-config read-only start summary (HUD / Start Page)",
    "     check                     Side-effect-free gate & liveness check",
    "     doctor [--strict]         Probe host capabilities & L0-L4 topology (read-only)",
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
    "     vault discover|registry|list|propose|validate|assemble|rollback  Read-only multi-vault routing",
    "     uninstall --plan          List companion vault/hook cleanup plan (read-only)",
    "     nav                       Interactive read-only menu (non-TTY guidance; --json catalog)",
    "     Example: aperture nav --json",
    "",
    "  Decision node (RFC 0004):",
    "     decide --checkpoint <file> --proposal <file> [--mode <m>] [--companion <dir>] [--json]",
    "     assist-check --request <file> --response <file> [--companion <dir>] [--json]",
    "     rollback --checkpoint <id> --corpse <id> --reason <code> --companion <dir> [--json]",
    "     escalate --checkpoint <id> --reason <code> --companion <dir> [--json]",
    "     receipts --companion <dir> [--json]",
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

export function parseArgs(argv) {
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
    else if (arg === "--registry") opts.registry = argv[++i];
    else if (arg === "--from") opts.fromVault = argv[++i];
    else if (arg === "--dim") (opts.dims ??= []).push(argv[++i]);
    else if (arg === "--kind") opts.kind = argv[++i];
    else if (arg === "--status") opts.status = argv[++i];
    else if (arg === "--max-hops") opts.maxHops = Number(argv[++i]);
    else if (arg === "--allowed-scope") (opts.allowedScopes ??= []).push(argv[++i]);
    else if (arg === "--revoked-vault") (opts.revokedVaults ??= []).push(argv[++i]);
    else if (arg === "--revoked-route") (opts.revokedRoutes ??= []).push(argv[++i]);
    else if (arg === "--revoked-pointer") (opts.revokedPointers ??= []).push(argv[++i]);
    else if (arg === "--home-vault") opts.homeVault = argv[++i];
    else if (arg === "--proposal") opts.proposal = argv[++i];
    else if (arg === "--commit") opts.commit = argv[++i];
    else if (arg === "--checkpoint") opts.checkpoint = argv[++i];
    else if (arg === "--request") opts.request = argv[++i];
    else if (arg === "--response") opts.response = argv[++i];
    else if (arg === "--corpse") opts.corpse = argv[++i];
    else if (arg === "--spec") opts.spec = argv[++i];
    else if (arg === "--vault") (opts.vaultSpecs ??= []).push(argv[++i]);
    else if (arg === "--budget-tokens") opts.budgetTokens = Number(argv[++i]);
    else if (arg === "--nl") opts.nlBridge = true;
    else if (arg === "--strict") opts.strict = true;
    else if (arg === "--now") opts.now = argv[++i];
    else if (arg === "--record-receipt") opts.recordReceipt = true;
    else if (["--keep", "--drop", "--reject", "--forget"].includes(arg)) {
      opts.pinAction = arg.slice(2);
    }
    else if (arg === "--read") opts.pinRead = true;
    else if (!arg.startsWith("-")) opts.positionals.push(arg);
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}
