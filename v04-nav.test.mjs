import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");
const navFile = path.join(root, "nav.mjs");

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    input: "",
    timeout: 5000,
    shell: false,
    windowsHide: true,
    ...options,
  });
}

function snapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        entries.push(`${path.relative(dir, full)}/`);
        walk(full);
      } else {
        const stat = fs.statSync(full);
        entries.push(`${path.relative(dir, full)}:${stat.size}:${Math.round(stat.mtimeMs)}`);
      }
    }
  };
  walk(dir);
  return entries;
}

test("nav non-TTY exits cleanly without blocking or touching business dirs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocerina-v04-nav-"));
  const home = path.join(dir, "home");
  const business = path.join(dir, "business");
  const companion = path.join(dir, "companion");
  fs.mkdirSync(business, { recursive: true });
  const before = { home: snapshot(home), business: snapshot(business), companion: snapshot(companion) };
  const scope = ["--business", business, "--companion", companion];
  const cliRun = runNode([cli, "nav", ...scope], { env: { ...process.env, APERTURE_HOME: home } });
  assert.equal(cliRun.error, undefined);
  assert.equal(cliRun.status, 0);
  assert.equal(cliRun.stderr, "");
  assert.match(cliRun.stdout, /aperture help/);
  assert.equal(cliRun.stdout.includes("\x1b"), false);
  const directRun = runNode([navFile, ...scope], { env: { ...process.env, APERTURE_HOME: home } });
  assert.equal(directRun.error, undefined);
  assert.equal(directRun.status, 0);
  assert.match(directRun.stdout, /aperture help/);
  assert.deepEqual(
    { home: snapshot(home), business: snapshot(business), companion: snapshot(companion) },
    before,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("nav --json returns a valid read-only catalog from CLI and standalone", () => {
  for (const args of [[cli, "nav", "--json"], [navFile, "--json"]]) {
    const result = runNode(args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const catalog = JSON.parse(result.stdout);
    assert.equal(catalog.operation, "nav");
    assert.equal(catalog.schema_version, "nav-v0");
    assert.equal(catalog.read_only, true);
    assert.equal(catalog.tty, false);
    assert.deepEqual(catalog.groups.map((group) => group.id), [
      "start-check",
      "memory-probe",
      "plugins",
      "lease-inventory",
    ]);
    for (const group of catalog.groups) {
      assert.ok(group.title.length > 0);
      assert.ok(group.example.startsWith("aperture "));
      assert.ok(group.items.length > 0);
    }
    assert.deepEqual(catalog.menu.map((item) => item.label), [
      "Check status (check)",
      "Probe memory (probe)",
      "List plugins (plugin list)",
      "Watch & Vault GC (watch status + vault gc --plan)",
      "Uninstall plan (uninstall --plan)",
      "Quit",
    ]);
    assert.deepEqual(catalog.menu.map((item) => item.key), ["1", "2", "3", "4", "5", "q"]);
    for (const item of catalog.menu) {
      for (const command of item.commands) {
        assert.match(command, /^(check|probe|plugin list|watch status|vault gc --plan|uninstall --plan)/);
      }
    }
  }
});

test("grouped help has four flow groups with copy-pasteable examples", () => {
  for (const args of [[cli], [cli, "help"], [cli, "--help"]]) {
    const result = runNode(args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.includes("\x1b"), false);
    assert.match(result.stdout, /Usage: aperture <command> \[options\]/);
    assert.match(result.stdout, /--version\s+Print the release version/);
    assert.match(result.stdout, /1\. Start & check/);
    assert.match(result.stdout, /2\. Memory probe & pointers/);
    assert.match(result.stdout, /3\. Plugins & approval/);
    assert.match(result.stdout, /4\. Lease & read-only inventory/);
    const examples = result.stdout.split(/\r?\n/).filter((line) => /^\s*Example: aperture /.test(line));
    assert.equal(examples.length, 4);
    for (const example of [
      "aperture start --json",
      'aperture probe --query "decision" --full',
      "aperture plugin list --json",
      "aperture nav --json",
    ]) {
      assert.ok(examples.some((line) => line.includes(example)), `missing example ${example}`);
    }
    for (const command of [
      "probe --query <text>",
      "open <ref>",
      "plugin list",
      "plugin plan <id>",
      "plugin approve <id> --plan-hash <hash>",
      "plugin revoke <id>",
      "watch start|tick|status|stop",
      "vault gc --plan",
      "uninstall --plan",
      "Zero-config defaults:",
    ]) {
      assert.ok(result.stdout.includes(command), `missing help command ${command}`);
    }
    for (const line of result.stdout.split(/\r?\n/)) assert.ok(line.length <= 120, `help line too long: ${line}`);
  }
});

test("nav.mjs stays standalone, zero-dependency, and within the 120-line contract", () => {
  const source = fs.readFileSync(navFile, "utf8");
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  assert.ok(lines.length <= 120, `nav.mjs has ${lines.length} lines`);
  assert.deepEqual(lines.filter((line) => line.length > 120), []);
  assert.match(source, /node:readline\/promises/);
  for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
    assert.ok(match[1].startsWith("node:"), `unexpected external import: ${match[1]}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.files.includes("nav.mjs"));
  assert.ok(pkg.files.includes("probe-adapters.mjs"));
  assert.ok(/\bwindowsHide:\s*true\b/.test(source));
  assert.equal(/\bshell:\s*true\b/.test(source), false);
  const version = runNode([cli, "--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), "0.4.0-alpha.1");
});
