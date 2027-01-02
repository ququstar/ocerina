import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");
const oc = path.join(root, "bin", "oc.mjs");
const adapter = path.join(root, "hooks", "freehand-adapter.mjs");

function context(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(business, { recursive: true });
  return { base, business, companion };
}

function run(file, args, cwd) {
  return execFileSync(process.execPath, [file, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

function json(file, args, ctx) {
  return JSON.parse(run(file, [...args, "--json", "--business", ctx.business, "--companion", ctx.companion], ctx.business));
}

function runRaw(file, args, cwd) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

test("start creates a verifiable doorplate and oc alias opens it", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-doorplate-");
  const started = json(cli, ["start"], ctx);
  assert.equal(started.doorplate.schema_version, "doorplate-v0");
  assert.equal(started.doorplate.ref, started.ref);
  assert.equal(started.doorplate.status, "active");
  for (const key of ["scope", "epoch", "receipt", "hash", "source", "status"]) {
    assert.ok(Object.hasOwn(started.doorplate, key), `missing doorplate field ${key}`);
  }
  const opened = json(oc, ["open", started.ref], ctx);
  assert.equal(opened.operation, "open");
  assert.equal(opened.kind, "projection");
  assert.equal(opened.doorplate.status, "active");
  assert.equal(opened.doorplate.ref, started.ref);
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("expired and revoked doorplates return explicit status", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-doorplate-state-");
  const expired = json(cli, ["start", "--expires-at", "2000-01-01T00:00:00.000Z"], ctx);
  const expiredOpen = json(cli, ["open", expired.ref], ctx);
  assert.equal(expiredOpen.status, "expired");
  assert.equal(expiredOpen.doorplate.status, "expired");

  const active = json(cli, ["start", "--force"], ctx);
  json(cli, ["revoke", "--target", active.ref, "--reason", "doorplate-test"], ctx);
  const revoked = json(cli, ["open", active.ref], ctx);
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.doorplate.status, "revoked");
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("doorplate expiry updates append a new record and report expired", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-doorplate-expiry-");
  const started = json(cli, ["start"], ctx);
  assert.equal(started.doorplate.status, "active");
  const expired = json(cli, ["start", "--expires-at", "2020-01-01T00:00:00Z"], ctx);
  assert.equal(expired.ref, started.ref);
  assert.equal(expired.doorplate.status, "expired");
  assert.equal(expired.doorplate.expires_at, "2020-01-01T00:00:00Z");
  const opened = json(oc, ["open", started.ref], ctx);
  assert.equal(opened.status, "expired");
  assert.equal(opened.doorplate.status, "expired");
  const records = fs.readFileSync(path.join(ctx.companion, "doorplates.jsonl"), "utf8")
    .trim().split(/\r?\n/).map(JSON.parse).filter((record) => record.ref === started.ref);
  assert.equal(records.length, 2);
  json(cli, ["revoke", "--target", expired.ref, "--reason", "expired-revoked"], ctx);
  const revoked = json(oc, ["open", expired.ref], ctx);
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.doorplate.status, "revoked");
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("watch appends created changed removed drift receipts and dedupes unchanged ticks", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-drift-");
  const started = json(cli, ["watch", "start", "--ttl", "60s"], ctx);
  const first = path.join(ctx.business, "new.txt");
  fs.writeFileSync(first, "one\n", "utf8");
  const created = json(cli, ["watch", "tick"], ctx);
  assert.equal(created.delta.drift_events[0].kind, "created");
  fs.writeFileSync(first, "two\n", "utf8");
  const changed = json(cli, ["watch", "tick"], ctx);
  assert.equal(changed.delta.drift_events[0].kind, "changed");
  const unchanged = json(cli, ["watch", "tick"], ctx);
  assert.equal(unchanged.changed, false);
  fs.rmSync(first);
  const removed = json(cli, ["watch", "tick"], ctx);
  assert.equal(removed.delta.drift_events[0].kind, "removed");

  const ledger = fs.readFileSync(path.join(ctx.companion, "reality-ledger.jsonl"), "utf8")
    .trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(ledger.map((entry) => entry.kind), ["created", "changed", "removed"]);
  for (const entry of ledger) {
    assert.equal(typeof entry.receipt_hash, "string");
    assert.equal(typeof entry.observed_at, "string");
    assert.equal(entry.path, "new.txt");
  }
  assert.equal(json(cli, ["watch", "status"], ctx).last_changed[0], "new.txt");
  json(cli, ["watch", "stop"], ctx);
  assert.equal(started.status, "active");
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("unchanged watch ticks do not grow runtime receipts", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-receipt-growth-");
  fs.writeFileSync(path.join(ctx.business, "tracked.txt"), "one\n", "utf8");
  json(cli, ["watch", "start", "--ttl", "60s"], ctx);
  const receiptFile = path.join(ctx.companion, "runtime-receipts.jsonl");
  const receiptCount = () =>
    fs.readFileSync(receiptFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
  const baseline = receiptCount();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(json(cli, ["watch", "tick"], ctx).changed, false);
    assert.equal(receiptCount(), baseline);
  }
  fs.writeFileSync(path.join(ctx.business, "tracked.txt"), "two\n", "utf8");
  assert.equal(json(cli, ["watch", "tick"], ctx).changed, true);
  assert.equal(receiptCount(), baseline + 1);
  json(cli, ["watch", "stop"], ctx);
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("FreeHand recipe maps session, bash, and turn to replayable receipts", { concurrency: false }, () => {
  const ctx = context("ocerina-v04-freehand-");
  const started = json(cli, ["start"], ctx);
  const session = JSON.parse(run(adapter, [
    "session-start", "--business", ctx.business, "--companion", ctx.companion,
  ], ctx.business));
  assert.equal(session.hook, "on_session_start");
  const preBash = JSON.parse(run(adapter, [
    "pre-bash", "--command", "printf test", "--business", ctx.business,
    "--companion", ctx.companion,
  ], ctx.business));
  assert.equal(preBash.allowed, true);
  const postTurn = JSON.parse(run(adapter, [
    "post-turn", "--ref", started.ref, "--business", ctx.business,
    "--companion", ctx.companion,
  ], ctx.business));
  assert.equal(postTurn.line, `oc open ${started.ref}`);
  const stop = JSON.parse(run(adapter, [
    "stop", "--business", ctx.business, "--companion", ctx.companion,
  ], ctx.business));
  assert.equal(stop.status, "stopped");
  const receipts = fs.readFileSync(path.join(ctx.companion, "runtime-receipts.jsonl"), "utf8")
    .trim().split(/\r?\n/).map(JSON.parse);
  assert.ok(receipts.some((entry) => entry.event === "watch_start"));
  assert.ok(receipts.some((entry) => entry.event === "freehand_session_start"));
  assert.ok(receipts.some((entry) => entry.event === "freehand_pre_bash" && entry.state === "allowed"));
  assert.ok(receipts.some((entry) => entry.event === "freehand_post_turn"));
  assert.ok(receipts.some((entry) => entry.event === "watch_stop"));
  fs.rmSync(ctx.base, { recursive: true, force: true });
});

test("FreeHand adapter requires companion, rejects overlap, validates ttl, and ignores business policy",
  { concurrency: false }, () => {
    const ctx = context("ocerina-v04-freehand-guard-");
    fs.writeFileSync(
      path.join(ctx.business, "aperture.policy.json"),
      JSON.stringify({
        schema_version: "m2-policy-v0",
        allow_dirs: [ctx.business],
        allow_endpoints: [],
        max_privilege: "P0",
        pipes: ["p0"],
        fork_guard: { allow_self_fork: false },
      }),
      "utf8",
    );
    const missing = runRaw(adapter, ["session-start", "--business", ctx.business], ctx.business);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /usage: freehand-adapter\.mjs/);
    assert.match(missing.stderr, /--companion is required/);
    const overlapping = path.join(ctx.business, ".ocerina-companion");
    for (const [hook, extra] of [
      ["session-start", []],
      ["pre-bash", ["--command", "printf test"]],
      ["post-turn", ["--ref", "projection:test"]],
      ["stop", []],
    ]) {
      const result = runRaw(
        adapter,
        [hook, ...extra, "--business", ctx.business, "--companion", overlapping],
        ctx.business,
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /must be disjoint/);
    }
    const session = JSON.parse(run(adapter, [
      "session-start", "--business", ctx.business, "--companion", ctx.companion,
    ], ctx.business));
    assert.equal(session.lease.status, "active");
    const badTtl = runRaw(adapter, [
      "session-start", "--ttl", "invalid", "--business", ctx.business, "--companion", ctx.companion,
    ], ctx.business);
    assert.equal(badTtl.status, 1);
    assert.match(badTtl.stderr, /--ttl requires a duration/);
    const preBash = JSON.parse(run(adapter, [
      "pre-bash", "--command", "printf test", "--business", ctx.business, "--companion", ctx.companion,
    ], ctx.business));
    assert.equal(preBash.allowed, true);
    const stop = JSON.parse(run(adapter, [
      "stop", "--business", ctx.business, "--companion", ctx.companion,
    ], ctx.business));
    assert.equal(stop.status, "stopped");
    fs.rmSync(ctx.base, { recursive: true, force: true });
  });

test("FreeHand real stdin wire handles lifecycle events and rejects pre_bash with stderr", { concurrency: false }, () => {
  const ctx = context("ocerina-v041-wire-");
  const home = path.join(ctx.base, "freehand-home");
  fs.mkdirSync(home);
  const env = { ...process.env, FREEHAND_HOME: home };
  const wire = (event) => spawnSync(process.execPath, [adapter], {
    cwd: ctx.business, input: JSON.stringify({ event, session: "wire", cwd: ctx.business,
      command: "printf test" }), encoding: "utf8", windowsHide: true, env,
  });
  const started = wire("on_session_start");
  assert.equal(started.status, 0);
  assert.equal(wire("pre_bash").status, 0);
  assert.equal(wire("post_bash").status, 0);
  assert.equal(wire("post_turn").status, 0);
  assert.equal(wire("status_line").status, 0);
  assert.equal(wire("on_session_end").status, 0);
  const blocked = wire("pre_bash");
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /watch-lease-unavailable/);
  fs.rmSync(ctx.base, { recursive: true, force: true });
});
