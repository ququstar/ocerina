import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compareValues, findPackets, packet, pinProposal } from "./generic.mjs";

const cli = path.join(process.cwd(), "bin", "oc.mjs");

test("generic packet primitives keep L0 deterministic and split raw/aside", () => {
  const first = packet({ operation: "read", id: "a", content: { text: "one" } });
  const second = packet({ operation: "read", id: "a", content: { text: "one" } });
  assert.deepEqual(first, second);
  assert.equal(compareValues({ a: 1 }, { a: 1 }).equal, true);
  assert.deepEqual(findPackets([{ id: "b", text: "two" }, { id: "a", text: "one" }], "one").map((x) => x.id), ["a"]);
  assert.equal(pinProposal("ref-1").proposal_only, true);
});

test("oc short commands emit a packet envelope and preserve old CLI", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-generic-"));
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(business);
  const run = (args) => spawnSync(process.execPath, [cli, ...args, "--business", business, "--companion", companion], {
    cwd: business, encoding: "utf8", windowsHide: true,
  });
  const pin = run(["p", "projection:test"]);
  assert.equal(pin.status, 0);
  const pinBody = JSON.parse(pin.stdout);
  assert.equal(pinBody.operation, "pin");
  assert.equal(pinBody.packet.status, "proposal");
  const find = run(["f", "missing"]);
  assert.equal(find.status, 0);
  assert.deepEqual(JSON.parse(find.stdout).packet, []);
  const help = run(["help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /oc f <query>/);
  fs.rmSync(base, { recursive: true, force: true });
});

test("path locators support ordered batch reads, line ranges, lexical find, and pin tombstones", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-generic-path-"));
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(path.join(business, "docs"), { recursive: true });
  fs.writeFileSync(path.join(business, "docs", "design.md"), "alpha\nbeta\ngamma\n", "utf8");
  const run = (args) => spawnSync(process.execPath, [cli, ...args, "--business", business, "--companion", companion], {
    cwd: business, encoding: "utf8", windowsHide: true,
  });
  const read = JSON.parse(run(["r", "docs/design.md:2", "docs/design.md:1"]).stdout);
  assert.deepEqual(read.packet.map((item) => item.id), ["docs/design.md:2-2", "docs/design.md:1-1"]);
  assert.equal(read.packet[0].content_hash, read.packet[0].content_hash);
  const found = JSON.parse(run(["f", "beta"]).stdout);
  assert.ok(found.packet.some((item) => item.id === "docs/design.md"));
  const changed = JSON.parse(run(["x", "docs/design.md:1", "docs/design.md:2"]).stdout);
  assert.equal(changed.packet.status, "changed");
  assert.equal(changed.packet.content_hash.length, 64);
  assert.equal(changed.raw.left.text, undefined);
  const fullCompare = JSON.parse(run(["x", "docs/design.md:1", "docs/design.md:2", "--full"]).stdout);
  assert.equal(fullCompare.raw.left.text, "alpha\nbeta\ngamma\n");
  const kept = JSON.parse(run(["p", "docs/design.md:1", "--keep"]).stdout);
  assert.equal(kept.packet.status, "recorded");
  assert.equal(kept.aside.proposal_only, false);
  const forgotten = JSON.parse(run(["p", "docs/design.md:1", "--forget"]).stdout);
  assert.equal(forgotten.packet.status, "recorded");
  const blocked = JSON.parse(run(["p", "docs/design.md:1", "--keep"]).stdout);
  assert.equal(blocked.packet.status, "tombstoned");
  const forgottenRead = JSON.parse(run(["r", "docs/design.md:1"]).stdout);
  assert.equal(forgottenRead.packet.status, "forgotten");
  assert.equal(forgottenRead.raw, null);
  const forgottenBatch = JSON.parse(run(["r", "docs/design.md:1", "docs/design.md:2"]).stdout);
  assert.ok(forgottenBatch.packet.every((item) => item.status === "forgotten"));
  assert.equal(forgottenBatch.raw, null);
  const forgottenCompare = JSON.parse(run(["x", "docs/design.md:1", "docs/design.md:2"]).stdout);
  assert.equal(forgottenCompare.packet.status, "forgotten");
  assert.equal(forgottenCompare.raw, null);
  const forgottenFind = JSON.parse(run(["f", "beta"]).stdout);
  const forgottenFound = forgottenFind.packet.find((item) => item.id === "docs/design.md");
  assert.equal(forgottenFound.status, "forgotten");
  fs.writeFileSync(path.join(business, "README.md"), "aperture design\nvisible\n", "utf8");
  const readmeForget = JSON.parse(run(["p", "README.md:1-2", "--forget"]).stdout);
  assert.equal(readmeForget.aside.proposal_only, false);
  const readmeFind = JSON.parse(run(["f", "aperture"]).stdout);
  const readmePacket = readmeFind.packet.find((item) => item.id === "README.md");
  assert.equal(readmePacket.status, "forgotten");
  assert.equal(readmeFind.raw.lexical.find((item) => item === null) !== undefined, true);
  fs.rmSync(base, { recursive: true, force: true });
});

test("find defaults to a bounded assembled view and expands with --full", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-generic-budget-"));
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(business);
  for (let index = 0; index < 8; index += 1) {
    fs.writeFileSync(path.join(business, `note-${index}.md`), "shared needle\n", "utf8");
  }
  const run = (args) => spawnSync(process.execPath, [cli, ...args, "--business", business, "--companion", companion], {
    cwd: business, encoding: "utf8", windowsHide: true,
  });
  const bounded = JSON.parse(run(["f", "needle"]).stdout);
  assert.equal(bounded.packet.length, 4);
  assert.equal(bounded.aside.selected, 4);
  assert.equal(bounded.aside.budget_tokens, 320);
  assert.ok(bounded.aside.assembly.excluded.some((item) => item.reason === "slot_limit"));
  const full = JSON.parse(run(["f", "needle", "--full"]).stdout);
  assert.equal(full.packet.length, 8);
  assert.equal(full.aside.selected, 8);
  fs.rmSync(base, { recursive: true, force: true });
});

test("oc f and oc r block private home/.memory, .ssh, and .gnupg targets", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-generic-sensitive-"));
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(path.join(business, "home", ".memory", "identity"), { recursive: true });
  fs.mkdirSync(path.join(business, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(business, ".gnupg"), { recursive: true });
  fs.writeFileSync(path.join(business, "public.md"), "shared_secret_probe visible\n", "utf8");
  fs.writeFileSync(
    path.join(business, "home", ".memory", "identity", "diary.md"),
    "shared_secret_probe PRIVATE_DIARY_CANARY\n",
    "utf8",
  );
  fs.writeFileSync(path.join(business, ".ssh", "config"), "shared_secret_probe SSH_CANARY\n", "utf8");
  fs.writeFileSync(path.join(business, ".gnupg", "trust.txt"), "shared_secret_probe GPG_CANARY\n", "utf8");
  const run = (args) => spawnSync(process.execPath, [cli, ...args, "--business", business, "--companion", companion], {
    cwd: business, encoding: "utf8", windowsHide: true,
  });
  const found = run(["f", "shared_secret_probe", "--full"]);
  assert.equal(found.status, 0);
  assert.ok(found.stdout.includes("public.md"));
  assert.equal(found.stdout.includes("PRIVATE_DIARY_CANARY"), false);
  assert.equal(found.stdout.includes("diary.md"), false);
  assert.equal(found.stdout.includes("SSH_CANARY"), false);
  assert.equal(found.stdout.includes("GPG_CANARY"), false);
  for (const sensitivePath of ["home/.memory/identity/diary.md", ".ssh/config", ".gnupg/trust.txt"]) {
    const readRes = run(["r", sensitivePath]);
    assert.notEqual(readRes.status, 0);
    assert.equal(readRes.stdout.includes("CANARY"), false);
  }
  fs.rmSync(base, { recursive: true, force: true });
});
