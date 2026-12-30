#!/usr/bin/env node
// Zero-dependency read-only human navigation for aperture. Never blocks non-TTY stdin.
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "bin", "aperture.mjs");
const HINT = "aperture nav: interactive menu needs a TTY; run `aperture help` or `aperture nav --json`.";
export const NAV_GROUPS = Object.freeze([
  { id: "start-check", title: "Start & check", example: "aperture start --json", items: [
    { command: "start --json", description: "Start page summary" },
    { command: "check", description: "Check status (read-only)" },
    { command: "doctor", description: "Host capability probe" },
  ] },
  { id: "memory-probe", title: "Memory probe & pointers",
    example: 'aperture probe --query "decision" --full', items: [
    { command: "probe --query <text>", description: "Read-only memory probe" },
    { command: "probe --query <text> --full", description: "Expand clipped pointer line" },
    { command: "open <ref>", description: "Open a frame, segment, or pointer" },
  ] },
  { id: "plugins", title: "Plugins & approval", example: "aperture plugin list --json", items: [
    { command: "plugin list", description: "List external plugins" },
    { command: "plugin plan <id>", description: "Create approval plan" },
    { command: "plugin approve <id> --plan-hash <hash>", description: "Approve a plan" },
    { command: "plugin revoke <id>", description: "Revoke approval" },
  ] },
  { id: "lease-inventory", title: "Lease & read-only inventory", example: "aperture nav --json", items: [
    { command: "watch status", description: "Watch lease status" },
    { command: "vault gc --plan", description: "Vault GC read-only plan" },
    { command: "uninstall --plan", description: "Uninstall read-only plan" },
    { command: "nav", description: "Interactive read-only menu (this command)" },
  ] },
]);
export const NAV_MENU = Object.freeze([
  { key: "1", label: "Check status (check)", commands: ["check"] },
  { key: "2", label: "Probe memory (probe)", commands: ["probe --query <text>"] },
  { key: "3", label: "List plugins (plugin list)", commands: ["plugin list"] },
  { key: "4", label: "Watch & Vault GC (watch status + vault gc --plan)",
    commands: ["watch status", "vault gc --plan"] },
  { key: "5", label: "Uninstall plan (uninstall --plan)", commands: ["uninstall --plan"] },
  { key: "q", label: "Quit", commands: [] },
]);
export function navCatalog(tty = false) {
  return {
    operation: "nav", schema_version: "nav-v0", read_only: true, tty: Boolean(tty),
    hint: HINT, groups: NAV_GROUPS, menu: NAV_MENU,
  };
}
function runCli(args, ctx = {}) {
  return new Promise((resolve, reject) => {
    const full = [CLI, ...args];
    if (ctx.business) full.push("--business", ctx.business);
    if (ctx.companion) full.push("--companion", ctx.companion);
    const child = spawn(process.execPath, full, { stdio: ["ignore", "pipe", "pipe"],
      shell: false, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(out.trim())
      : reject(new Error(err.trim() || `command exited with code ${code}`)));
  });
}
async function execute(choice, rl, ctx) {
  if (choice === "1") return runCli(["check"], ctx);
  if (choice === "2") {
    const query = (await rl.question("Probe query (empty cancels): ")).trim();
    return query ? runCli(["probe", "--query", query], ctx) : "Cancelled.";
  }
  if (choice === "3") return runCli(["plugin", "list"], ctx);
  if (choice === "4") return [await runCli(["watch", "status"], ctx),
    await runCli(["vault", "gc", "--plan"], ctx)].join("\n");
  return choice === "5" ? runCli(["uninstall", "--plan"], ctx) : null;
}
async function menu(ctx) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write("aperture nav (read-only)\n");
    for (const item of NAV_MENU) process.stdout.write(`[${item.key}] ${item.label}\n`);
    for (;;) {
      const answer = (await rl.question("Select: ")).trim().toLowerCase();
      if (answer === "q" || answer === "quit") break;
      if (!NAV_MENU.some((item) => item.key === answer)) {
        process.stdout.write("Choose 1-5 or q.\n");
        continue;
      }
      try {
        const output = await execute(answer, rl, ctx);
        if (output) process.stdout.write(`${output}\n`);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        process.stdout.write(`Error: ${text}\n`);
      }
    }
  } finally {
    rl.close();
  }
}
export async function runNav({ json = false, business = null, companion = null } = {}) {
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (json) return process.stdout.write(`${JSON.stringify(navCatalog(tty), null, 2)}\n`);
  if (!tty) return process.stdout.write(`${HINT}\n`);
  await menu({ business, companion });
}
function isDirectRun() {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry !== "" && entry === path.resolve(fileURLToPath(import.meta.url));
}
if (isDirectRun()) {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] ?? null : null;
  };
  await runNav({ json: args.includes("--json"), business: value("--business"),
    companion: value("--companion") });
}
