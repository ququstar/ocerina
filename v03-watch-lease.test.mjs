import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");

function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(args, env = {}) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { windowsHide: true,
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  }));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("watch lease records deltas, isolates privacy paths, and keeps the companion consistent",
  { concurrency: false }, async () => {
  const home = temp("ocerina-v03-watch-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(path.join(business, "home", ".memory"), { recursive: true });
  fs.writeFileSync(path.join(business, "public.txt"), "one\n");
  fs.writeFileSync(path.join(business, ".env"), "TOKEN=private\n");
  fs.writeFileSync(path.join(business, "home", ".memory", "secret.md"), "PRIVATE\n");

  const started = run(["watch", "start", "--business", business, "--companion", companion, "--ttl", "60s"]);
  assert.equal(started.lease.status, "active");
  const leasePath = path.join(companion, "watch.lease.json");
  const before = fs.statSync(leasePath).mtimeNs;
  const unchanged = run(["watch", "tick", "--business", business, "--companion", companion]);
  assert.equal(unchanged.changed, false);
  assert.equal(fs.statSync(leasePath).mtimeNs, before);

  fs.appendFileSync(path.join(business, "public.txt"), "two\n");
  const changed = run(["watch", "tick", "--business", business, "--companion", companion]);
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.delta.changed_files, ["public.txt"]);
  const journal = fs.readFileSync(path.join(companion, "watch-journal.jsonl"), "utf8");
  assert.doesNotMatch(journal, /TOKEN|PRIVATE|\.env|secret/);

  const projection = run(["start", "--business", business, "--companion", companion]);
  assert.equal(projection.watch_deltas.length, 1);
  assert.match(projection.text, /\[WATCH\] changed_files=public\.txt/);
  const check = run(["check", "--business", business, "--companion", companion]);
  assert.equal(check.vault_git_consistent, true);
  assert.equal(check.watcher.status, "active");
  const businessBeforePlan = fs.readFileSync(path.join(business, "public.txt"), "utf8");
  const plan = run(["uninstall", "--plan", "--business", business, "--companion", companion]);
  assert.equal(plan.read_only, true);
  assert.equal(plan.watcher.operation, "watch-status");
  assert.equal(fs.readFileSync(path.join(business, "public.txt"), "utf8"), businessBeforePlan);

  run(["watch", "stop", "--business", business, "--companion", companion]);
});

test("detached watch observes changes, then stops without a remaining watcher",
  { concurrency: false }, async () => {
  const home = temp("ocerina-v03-detached-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  fs.writeFileSync(path.join(business, "data.txt"), "one\n");
  const started = run([
    "watch", "start", "--detached", "--business", business, "--companion", companion,
    "--ttl", "30s", "--idle-ttl", "20s", "--interval-ms", "100",
  ]);
  assert.equal(started.detached, true);
  await wait(350);
  const initial = run(["watch", "status", "--business", business, "--companion", companion]);
  assert.equal(initial.liveness, "alive");
  fs.appendFileSync(path.join(business, "data.txt"), "two\n");
  let observed = run(["watch", "status", "--business", business, "--companion", companion]);
  for (let attempt = 0; attempt < 12 && observed.ticks < 2; attempt += 1) {
    await wait(500);
    observed = run(["watch", "status", "--business", business, "--companion", companion]);
  }
  assert.ok(observed.ticks >= 2);
  assert.equal(observed.journal_entries >= 1, true);
  const stopped = run(["watch", "stop", "--business", business, "--companion", companion]);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.exit_confirmed, true);
});

test("ttl, parent exit, and stale process states are reported honestly",
  { concurrency: false }, async () => {
  const home = temp("ocerina-v03-life-");
  const business = path.join(home, "business");
  fs.mkdirSync(business, { recursive: true });
  fs.writeFileSync(path.join(business, "data.txt"), "one\n");

  const ttlCompanion = path.join(home, "ttl");
  run(["watch", "start", "--business", business, "--companion", ttlCompanion, "--ttl", "1s"]);
  await wait(1150);
  const ttlTick = run(["watch", "tick", "--business", business, "--companion", ttlCompanion]);
  assert.equal(ttlTick.reason, "ttl-expired");
  assert.deepEqual(ttlTick.side_effects_performed, ["companion watch lease"]);
  assert.equal(run(["watch", "status", "--business", business, "--companion", ttlCompanion]).liveness, "expired");

  const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 150)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const parentCompanion = path.join(home, "parent");
  run([
    "watch", "start", "--detached", "--business", business, "--companion", parentCompanion,
    "--ttl", "30s", "--until-pid", String(parent.pid), "--interval-ms", "100",
  ]);
  await new Promise((resolve) => parent.once("close", resolve));
  await wait(500);
  const parentStatus = run(["watch", "status", "--business", business, "--companion", parentCompanion]);
  assert.equal(parentStatus.liveness, "expired");
  assert.equal(parentStatus.stop_reason, "parent-exited");

  const staleCompanion = path.join(home, "stale");
  run([
    "watch", "start", "--detached", "--business", business, "--companion", staleCompanion,
    "--ttl", "30s", "--interval-ms", "100",
  ]);
  await wait(300);
  const stale = run(["watch", "status", "--business", business, "--companion", staleCompanion]);
  process.kill(stale.pid, "SIGKILL");
  await wait(100);
  const staleStatus = run(["watch", "status", "--business", business, "--companion", staleCompanion]);
  assert.equal(staleStatus.liveness, "stale");
});
