import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const hook = path.join(root, "hooks", "opelia-native-canary.mjs");
function run(input, event, business, companion) {
  return JSON.parse(execFileSync(process.execPath, [hook], {
    cwd: business, input, encoding: "utf8", windowsHide: true,
    env: { ...process.env, APERTURE_BUSINESS: business, APERTURE_COMPANION: companion,
      APERTURE_SESSION: "canary-test", APERTURE_HOOK_EVENT: event, APERTURE_HOOK_TIMEOUT_MS: "30000" },
  }));
}

test("native canary emits deterministic fallback cards before and after compaction", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opelia-native-canary-"));
  const business = path.join(home, "business");
  const companion = path.join(home, "companion");
  fs.mkdirSync(business, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: business, windowsHide: true });
  const before = run('{"hook":"PreCompact","session_id":"canary-test","prompt":"before"}\n', "PreCompact", business, companion);
  assert.equal(before.event, "PreCompact");
  assert.equal(before.self_now.status, "fallback");
  assert.deepEqual(before.self_now.missing, ["self:now", "RootRegistry"]);
  assert.equal(before.verification.phase, "before-compact");
  const after = run("", "SessionStart", business, companion);
  assert.equal(after.event, "SessionStart");
  assert.equal(after.verification.before_ref, before.working_set.ref);
  assert.equal(after.verification.after_ref, after.working_set.ref);
  assert.equal(after.verification.compare, "retained");
  assert.equal(after.verification.before_segments_hash, after.verification.after_segments_hash);
  assert.equal(after.oc_find, "ok");
  const stateFile = path.join(companion, "opelia-native-canary.json");
  const altered = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  altered.precompact_segments = [...altered.precompact_segments, { segment_id: "changed:1", status: "ok" }];
  fs.writeFileSync(stateFile, `${JSON.stringify(altered)}\n`);
  const changed = run("", "SessionStart", business, companion);
  assert.equal(changed.verification.compare, "changed");
  assert.notEqual(changed.verification.before_segments_hash, changed.verification.after_segments_hash);
  fs.rmSync(home, { recursive: true, force: true });
});

test("native canary ignores unrelated lifecycle events", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opelia-native-ignore-"));
  const out = execFileSync(process.execPath, [hook], { cwd: home, encoding: "utf8", windowsHide: true,
    env: { ...process.env, APERTURE_HOOK_EVENT: "PostCompact" } });
  assert.equal(out, "");
  fs.rmSync(home, { recursive: true, force: true });
});
