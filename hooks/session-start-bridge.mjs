#!/usr/bin/env node
// Tier 1 non-blocking SessionStart / PostCompact host bridge: emits Start Page or breath HUD.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "aperture.mjs");
const timeoutMs = Number.parseInt(process.env.APERTURE_HOOK_TIMEOUT_MS ?? "8000", 10);

try {
  const args = [cli, "start"];
  const event = String(process.env.APERTURE_HOOK_EVENT ?? "SessionStart");
  const mode = process.env.APERTURE_MODE ?? "default";
  if (event.toLowerCase().includes("compact")) args.push("--after-compact");
  else if (mode === "breath") args.push("--mode", "breath");
  if (process.env.APERTURE_SESSION) args.push("--session", process.env.APERTURE_SESSION);
  if (process.env.APERTURE_BUSINESS) args.push("--business", process.env.APERTURE_BUSINESS);
  if (process.env.APERTURE_COMPANION) args.push("--companion", process.env.APERTURE_COMPANION);
  if (process.env.APERTURE_JSON === "1") args.push("--json");
  const out = execFileSync(process.execPath, args, {
    cwd: process.env.APERTURE_BUSINESS ? path.resolve(process.env.APERTURE_BUSINESS) : process.cwd(),
    encoding: "utf8",
    timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000,
    windowsHide: true,
  });
  process.stdout.write(out);
} catch {
  // Never block host startup on bridge timeout or error.
  process.exitCode = 0;
}
