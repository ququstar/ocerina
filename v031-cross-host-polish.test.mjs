import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");

function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runJson(args, env = {}) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { windowsHide: true,
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  }));
}

function runRaw(args, env = {}) {
  return execFileSync(process.execPath, [cli, ...args], { windowsHide: true,
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("hook-driven watch lease reports mode=hook and liveness=hook-driven cleanly",
  { concurrency: false }, () => {
  const home = temp("ocerina-v031-hook-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  fs.writeFileSync(path.join(business, "app.txt"), "hello\n");

  const noneBefore = runJson(["watch", "status", "--business", business, "--companion", companion]);
  assert.equal(noneBefore.mode, "none");
  assert.equal(noneBefore.liveness, "none");

  const started = runJson(["watch", "start", "--business", business, "--companion", companion, "--ttl", "60s"]);
  assert.equal(started.mode, "hook");
  assert.equal(started.liveness, "hook-driven");
  assert.equal(started.status, "active");

  const status = runJson(["watch", "status", "--business", business, "--companion", companion]);
  assert.equal(status.mode, "hook");
  assert.equal(status.liveness, "hook-driven");
  assert.match(status.ttl_left, /^\d+[smh]/);

  const check = runJson(["check", "--business", business, "--companion", companion]);
  assert.equal(check.watcher.mode, "hook");
  assert.equal(check.watcher.liveness, "hook-driven");
  assert.match(check.watcher.ttl_left, /^\d+[smh]/);
  assert.deepEqual(check.watcher.last_changed, []);

  fs.writeFileSync(path.join(business, "app.txt"), "changed\n");
  runJson(["watch", "tick", "--business", business, "--companion", companion]);
  const checkAfter = runJson(["check", "--business", business, "--companion", companion]);
  assert.deepEqual(checkAfter.watcher.last_changed, ["app.txt"]);

  fs.rmSync(path.join(business, "app.txt"));
  runJson(["watch", "tick", "--business", business, "--companion", companion]);
  const checkAfterDelete = runJson(["check", "--business", business, "--companion", companion]);
  assert.deepEqual(checkAfterDelete.watcher.last_changed, ["app.txt"]);
  const statusAfterDelete = runJson(["watch", "status", "--business", business, "--companion", companion]);
  assert.deepEqual(statusAfterDelete.last_changed, ["app.txt"]);

  assert.throws(
    () => runJson(["watch", "start", "--business", business, "--companion", companion, "--ttl", "60s"]),
    /watch already active/,
  );

  runJson(["watch", "stop", "--business", business, "--companion", companion]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("stale detached watch lease is automatically replaced by a new watch start",
  { concurrency: false }, async () => {
  const home = temp("ocerina-v031-stale-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  fs.writeFileSync(path.join(business, "data.txt"), "one\n");

  const first = runJson([
    "watch", "start", "--detached", "--business", business, "--companion", companion,
    "--ttl", "60s", "--interval-ms", "100",
  ]);
  await wait(250);
  process.kill(first.watcher_pid, "SIGKILL");
  await wait(120);

  const stale = runJson(["watch", "status", "--business", business, "--companion", companion]);
  assert.equal(stale.mode, "detached");
  assert.equal(stale.liveness, "stale");

  const replaced = runJson(["watch", "start", "--business", business, "--companion", companion, "--ttl", "60s"]);
  assert.equal(replaced.replaced_stale_lease, first.lease_id);
  assert.equal(replaced.mode, "hook");
  assert.equal(replaced.liveness, "hook-driven");

  runJson(["watch", "stop", "--business", business, "--companion", companion]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("open <projection-ref> --json emits valid JSON and receipt backoff cools down then resets on open",
  { concurrency: false }, () => {
  const home = temp("ocerina-v031-backoff-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  fs.writeFileSync(path.join(business, "doc.txt"), "v0\n");

  let lastRef = null;
  for (let i = 1; i <= 5; i += 1) {
    fs.writeFileSync(path.join(business, "doc.txt"), `v${i}\n`);
    const started = runJson(["start", "--force", "--business", business, "--companion", companion]);
    lastRef = started.ref;
  }

  const openedJson = runJson(["open", lastRef, "--business", business, "--companion", companion]);
  assert.equal(openedJson.operation, "open");
  assert.equal(openedJson.kind, "projection");
  assert.equal(openedJson.ref, lastRef);
  assert.equal(typeof openedJson.text, "string");
  assert.ok(openedJson.text.length > 0);

  const openedText = runRaw(["open", lastRef, "--business", business, "--companion", companion]);
  assert.equal(openedText.trim(), openedJson.text.trim());

  execFileSync(process.execPath, [cli, "ingest-hook", "--business", business, "--companion", companion, "--json"], { windowsHide: true,
    cwd: root,
    input: JSON.stringify({
      hook_event_name: "PreCompact",
      session_id: "q-test",
      summary: "port is 18442 and 8080 is retired",
    }) + "\n",
    encoding: "utf8",
  });
  const multiQuery = runJson(["open", "--query", "8080 port .env", "--business", business, "--companion", companion]);
  assert.equal(multiQuery.count, 1);
  assert.equal(multiQuery.segments[0].segment_id, "q-test:1");

  const checkBackoff = runJson(["check", "--business", business, "--companion", companion]);
  assert.equal(checkBackoff.receipt_backoff.active, true);
  assert.equal(checkBackoff.receipt_backoff.reason, "high-delivered-zero-opened");
  assert.equal(checkBackoff.receipt_backoff.opened, 0);

  fs.writeFileSync(path.join(business, "extra-change.txt"), "forces-non-quiet\n");
  const backedOffStart = runJson(["start", "--business", business, "--companion", companion]);
  assert.equal(backedOffStart.quiet, false);
  assert.equal(backedOffStart.changed, true);
  assert.equal(backedOffStart.nudge_gate.backoff.active, true);
  assert.equal(backedOffStart.nudge_gate.reason, "receipt-backoff");
  assert.deepEqual(backedOffStart.nudges, []);
  assert.doesNotMatch(backedOffStart.text, /\[COMPONENT\]/);

  runJson(["open", lastRef, "--record-receipt", "--business", business, "--companion", companion]);
  const checkReset = runJson(["check", "--business", business, "--companion", companion]);
  assert.equal(checkReset.receipt_backoff.active, false);
  assert.equal(checkReset.receipt_backoff.opened, 1);

  fs.rmSync(home, { recursive: true, force: true });
});

test("vault gc --plan performs a read-only dual audit of orphan, incomplete, and stale-lease vaults",
  { concurrency: false }, async () => {
  const home = temp("ocerina-v031-gc-");
  const vaultRoot = path.join(home, "vaults");
  const healthyBiz = path.join(home, "healthy-biz");
  const orphanBiz = path.join(home, "orphan-biz");
  const staleBiz = path.join(home, "stale-biz");
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.mkdirSync(healthyBiz, { recursive: true });
  fs.mkdirSync(orphanBiz, { recursive: true });
  fs.mkdirSync(staleBiz, { recursive: true });
  fs.writeFileSync(path.join(healthyBiz, "a.txt"), "ok\n");
  fs.writeFileSync(path.join(orphanBiz, "b.txt"), "gone\n");
  fs.writeFileSync(path.join(staleBiz, "c.txt"), "stale\n");

  const healthyVault = path.join(vaultRoot, "v-healthy");
  const orphanVault = path.join(vaultRoot, "v-orphan");
  const incompleteVault = path.join(vaultRoot, "v-incomplete");
  const staleVault = path.join(vaultRoot, "v-stale");
  fs.mkdirSync(incompleteVault, { recursive: true });

  runJson(["start", "--business", healthyBiz, "--companion", healthyVault]);
  runJson(["start", "--business", orphanBiz, "--companion", orphanVault]);
  fs.rmSync(orphanBiz, { recursive: true, force: true });

  const staleStart = runJson([
    "watch", "start", "--detached", "--business", staleBiz, "--companion", staleVault,
    "--ttl", "60s", "--interval-ms", "100",
  ]);
  await wait(250);
  process.kill(staleStart.watcher_pid, "SIGKILL");
  await wait(120);

  assert.throws(
    () => runJson(["vault", "gc", "--vault-root", vaultRoot]),
    /read-only --plan only/,
  );

  const beforeDirs = fs.readdirSync(vaultRoot).sort();
  const plan = runJson(["vault", "gc", "--plan"], { APERTURE_HOME: home });
  const afterDirs = fs.readdirSync(vaultRoot).sort();

  assert.equal(plan.operation, "vault-gc-plan");
  assert.equal(plan.read_only, true);
  assert.deepEqual(plan.side_effects_performed, []);
  assert.deepEqual(afterDirs, beforeDirs);
  assert.equal(plan.vaults_scanned, 4);
  assert.equal(plan.healthy_vaults, 1);
  assert.equal(plan.orphan_vaults.length, 1);
  assert.equal(plan.orphan_vaults[0].vault_dir, orphanVault);
  assert.equal(plan.incomplete_vaults.length, 1);
  assert.equal(plan.incomplete_vaults[0].vault_dir, incompleteVault);
  assert.equal(plan.stale_leases.length, 1);
  assert.equal(plan.stale_leases[0].vault_dir, staleVault);
  assert.equal(plan.stale_leases[0].pid, staleStart.watcher_pid);

  fs.rmSync(home, { recursive: true, force: true });
});
