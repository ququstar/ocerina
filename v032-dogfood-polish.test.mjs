import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");

function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { cwd = root, env = {}, input } = {}) {
  const options = { cwd, env: { ...process.env, ...env }, encoding: "utf8" };
  if (input !== undefined) options.input = input;
  return execFileSync(process.execPath, [cli, ...args], { ...options, windowsHide: true });
}

test("start and open dedupe duplicate segment_id rows and compact identical summary",
  { concurrency: false }, () => {
  const home = temp("dogfood-dedupe-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { windowsHide: true, cwd: business });
  const env = { APERTURE_HOME: home };
  const scope = ["--business", business, "--companion", companion];

  const first = JSON.parse(runCli(["ingest-hook", ...scope], {
    cwd: business,
    env,
    input: '{"hook":"PreCompact","session_id":"dup-s","prompt":"older copy"}\n',
  }));
  assert.equal(first.segment_id, "dup-s:1");
  assert.equal(first.summary, first.normalized);

  const latest = { ...first, normalized: "latest copy", summary: "latest copy", status: "ok" };
  const ingestFile = path.join(companion, "ingest-hook.jsonl");
  fs.appendFileSync(ingestFile, JSON.stringify(latest) + "\n", "utf8");

  const started = JSON.parse(runCli(["start", "--after-compact", "--json", ...scope], {
    cwd: business,
    env,
  }));
  assert.deepEqual(started.segments.map((segment) => segment.segment_id), ["dup-s:1"]);
  assert.equal(started.segments[0].status, "ok");
  assert.equal((started.text.match(/\+ ingest:segment dup-s:1/g) ?? []).length, 1);
  assert.equal((started.text.match(/aperture open dup-s:1/g) ?? []).length, 1);
  assert.match(started.text, /1 ok segment\(s\)/);

  const textOutput = runCli(["start", "--after-compact", ...scope], { cwd: business, env });
  assert.equal((textOutput.match(/\+ ingest:segment dup-s:1/g) ?? []).length, 1);
  assert.equal((textOutput.match(/aperture open dup-s:1/g) ?? []).length, 1);

  const queried = JSON.parse(runCli(["open", "--query", "copy", ...scope], { cwd: business, env }));
  assert.equal(queried.count, 1);
  assert.equal(queried.segments.length, 1);
  assert.equal(queried.segments[0].segment_id, "dup-s:1");
  assert.equal(queried.segments[0].preview, "latest copy");
  const older = JSON.parse(runCli(["open", "--query", "older", ...scope], { cwd: business, env }));
  assert.equal(older.count, 0);

  const opened = JSON.parse(runCli(["open", "dup-s:1", ...scope], { cwd: business, env }));
  assert.equal(opened.normalized, "latest copy");
  assert.equal(Object.hasOwn(opened, "summary"), false);
  assert.equal(opened.raw_hash, first.raw_hash);
  assert.equal(opened.normalized_hash, first.normalized_hash);

  const legacy = {
    ...first,
    segment_id: "legacy:1",
    session_id: "legacy",
    normalized: "full normalized text",
    summary: "short summary",
  };
  fs.appendFileSync(ingestFile, JSON.stringify(legacy) + "\n", "utf8");
  const openedLegacy = JSON.parse(runCli(["open", "legacy:1", ...scope], { cwd: business, env }));
  assert.equal(openedLegacy.normalized, "full normalized text");
  assert.equal(openedLegacy.summary, "short summary");

  fs.rmSync(home, { recursive: true, force: true });
});

test("repeated malformed ingest lines receive distinct segment ids", { concurrency: false }, () => {
  const home = temp("dogfood-invalid-");
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  const env = { APERTURE_HOME: home };
  const scope = ["--business", business, "--companion", companion];

  const first = JSON.parse(runCli(["ingest-hook", ...scope], {
    cwd: business,
    env,
    input: "not-json\n",
  }));
  const second = JSON.parse(runCli(["ingest-hook", ...scope], {
    cwd: business,
    env,
    input: "not-json\n",
  }));
  assert.equal(first.status, "failed");
  assert.equal(second.status, "failed");
  assert.equal(first.segment_id, "unknown:1");
  assert.equal(second.segment_id, "unknown:2");

  const started = JSON.parse(runCli(["start", "--json", ...scope], { cwd: business, env }));
  assert.deepEqual(started.segments.map((segment) => segment.segment_id), ["unknown:1", "unknown:2"]);

  fs.rmSync(home, { recursive: true, force: true });
});
