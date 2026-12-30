#!/usr/bin/env node
// Tier 1 non-blocking PreCompact host bridge: pipes stdin JSONL into companion vault.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "aperture.mjs");
const timeoutMs = Number.parseInt(process.env.APERTURE_HOOK_TIMEOUT_MS ?? "8000", 10);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  return Buffer.concat(chunks);
}

try {
  const payload = await readStdin();
  if (!payload.length) process.exit(0);
  const args = [cli, "ingest-hook"];
  if (process.env.APERTURE_BUSINESS) args.push("--business", process.env.APERTURE_BUSINESS);
  if (process.env.APERTURE_COMPANION) args.push("--companion", process.env.APERTURE_COMPANION);
  const out = execFileSync(process.execPath, args, {
    cwd: process.env.APERTURE_BUSINESS ? path.resolve(process.env.APERTURE_BUSINESS) : process.cwd(),
    input: payload,
    encoding: "utf8",
    timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000,
    windowsHide: true,
  });
  process.stdout.write(out);
} catch {
  // Never block host lifecycle on hook bridge failure.
  process.exitCode = 0;
}
