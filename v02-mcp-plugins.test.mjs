import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PluginLoader, approvePlugin, findPlugin, invokePlugin, pluginPlan, revokePlugin } from "./plugins.mjs";
import { isPathNestedOrSame } from "./m1-5-companion.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");
const mcp = path.join(root, "bin", "aperture-mcp.mjs");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, "utf8");
  return file;
}

function manifest(id, kind, transport, sideEffect = "none") {
  return { schema_version: "component-manifest-v0", id, kind, side_effect: sideEffect, transport };
}

function runMcp(messages, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcp], { windowsHide: true, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(stderr || `MCP exited with ${code}`));
      else resolve(stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)));
    });
    child.stdin.end(`${messages.map((message) => JSON.stringify(message)).join("\n")}\n`);
  });
}

function runCli(args, env = {}) {
  return execFileSync(process.execPath, [cli, ...args], { windowsHide: true,
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("MCP handshake exposes four tools and executes all stable contracts", async () => {
  const home = tempDir("ocerina-v02-mcp-");
  const business = path.join(home, "business");
  fs.mkdirSync(business);
  const messages = await runMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "aperture_start", arguments: { business } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "aperture_check", arguments: { business } } },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "aperture_ingest", arguments: { business, payload: { session_id: "mcp", prompt: "hello" } } },
    },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "aperture_open", arguments: { business, list: true } } },
    { jsonrpc: "2.0", id: 7, method: "ping" },
  ], { APERTURE_HOME: home });
  assert.equal(messages[0].result.capabilities.tools !== undefined, true);
  assert.deepEqual(messages[1].result.tools.map((tool) => tool.name), [
    "aperture_start",
    "aperture_check",
    "aperture_open",
    "aperture_ingest",
  ]);
  for (const id of [3, 4, 5, 6]) {
    const message = messages.find((item) => item.id === id);
    assert.ok(message?.result?.content?.[0]?.text);
  }
  assert.deepEqual(messages.find((item) => item.id === 7)?.result, {});
});

test("stdio-oneshot validates a strict line and degrades dirty or timed out providers", async () => {
  const dir = tempDir("ocerina-v02-oneshot-");
  const good = writeExecutable(dir, "good.mjs", "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({packets:[{ok:true}],proposals:[],provenance:[{source:'good'}],cost_ms:1})));\n");
  const dirty = writeExecutable(dir, "dirty.mjs", "console.log('diagnostic'); console.log(JSON.stringify({packets:[],proposals:[],provenance:[],cost_ms:1}));\n");
  const slow = writeExecutable(dir, "slow.mjs", "setTimeout(() => console.log(JSON.stringify({packets:[],proposals:[],provenance:[],cost_ms:1})), 500);\n");
  const base = (file) => manifest(path.basename(file), "pipe", { kind: "stdio-oneshot", command: process.execPath, args: [file] });
  const ok = await invokePlugin(base(good), { business_dir: dir, budget_ms: 1000 });
  assert.equal(ok.packets[0].ok, true);
  const bad = await invokePlugin(base(dirty), { business_dir: dir, budget_ms: 1000 });
  assert.equal(bad.packets[0].message, "[ABSENCE] degraded");
  const timeout = await invokePlugin(base(slow), { business_dir: dir, budget_ms: 30 });
  assert.equal(timeout.packets[0].reason, "plugin timeout");
});

test("stdio-jsonrpc reuses one process per session and closes cleanly", async () => {
  const dir = tempDir("ocerina-v02-jsonrpc-");
  const script = writeExecutable(
    dir,
    "rpc.mjs",
    "import readline from 'node:readline'; const rl=readline.createInterface({input:process.stdin}); let n=0; rl.on('line',line=>{const m=JSON.parse(line); n++; console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{packets:[{round:n}],proposals:[],provenance:[{pid:process.pid}],cost_ms:0}}));});\n",
  );
  const loader = new PluginLoader();
  const item = manifest("rpc", "pipe", { kind: "stdio-jsonrpc", command: process.execPath, args: [script] });
  const first = await loader.invoke(item, { business_dir: dir, session_id: "same", budget_ms: 1000 });
  const second = await loader.invoke(item, { business_dir: dir, session_id: "same", budget_ms: 1000 });
  assert.equal(first.packets[0].round, 1);
  assert.equal(second.packets[0].round, 2);
  assert.equal(first.provenance[0].pid, second.provenance[0].pid);
  loader.close();
});

test("local-http enforces loopback, strict plan -> approve binding, and revocation", async () => {
  const dir = tempDir("ocerina-v02-http-");
  const companion = path.join(dir, "companion");
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ packets: [{ http: true }], proposals: [], provenance: [], cost_ms: 1 }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const item = manifest("http", "pipe", { kind: "local-http", url: `http://127.0.0.1:${port}/invoke` });
  await assert.rejects(() => invokePlugin(item, { business_dir: dir, budget_ms: 100 }, { companionDir: companion }));
  assert.throws(() => approvePlugin(item, { companionDir: companion }), /--plan-hash/);
  const pending = pluginPlan(item, { companionDir: companion });
  assert.equal(pending.url, `http://127.0.0.1:${port}/invoke`);
  assert.throws(() => approvePlugin(item, { companionDir: companion, planHash: "wrong" }), /stale or mismatched/);
  approvePlugin(item, { companionDir: companion, planHash: pending.plan_hash, reason: "verified" });
  const approved = await invokePlugin(item, { business_dir: dir, budget_ms: 100 }, { companionDir: companion });
  assert.equal(approved.packets[0].http, true);
  const movedUrl = manifest("http", "pipe", { kind: "local-http", url: `http://127.0.0.1:${port}/other` });
  await assert.rejects(() => invokePlugin(movedUrl, { business_dir: dir, budget_ms: 100 }, { companionDir: companion }));
  revokePlugin(item, { companionDir: companion, reason: "done" });
  await assert.rejects(() => invokePlugin(item, { business_dir: dir, budget_ms: 100 }, { companionDir: companion }));
  await assert.rejects(
    () => invokePlugin({ ...item, transport: { kind: "local-http", url: "http://user:pass@example.com" } }, { business_dir: dir }),
  );
  await new Promise((resolve) => server.close(resolve));
});

test("CLI plugin approve rejects missing --plan-hash and requires prior plan", () => {
  const dir = tempDir("ocerina-v02-cli-approve-");
  const business = path.join(dir, "business");
  const home = path.join(dir, "home");
  const companion = path.join(dir, "companion");
  const plugins = path.join(home, "plugins");
  fs.mkdirSync(business, { recursive: true });
  fs.mkdirSync(plugins, { recursive: true });
  fs.writeFileSync(
    path.join(plugins, "local-svc.json"),
    JSON.stringify(manifest("local-svc", "pipe", { kind: "local-http", url: "http://127.0.0.1:19999/hook" })),
    "utf8",
  );
  assert.throws(
    () => runCli(["plugin", "approve", "local-svc", "--business", business, "--companion", companion], { APERTURE_HOME: home }),
  );
  const planned = JSON.parse(
    runCli(["plugin", "plan", "local-svc", "--json", "--business", business, "--companion", companion], { APERTURE_HOME: home }),
  );
  const approved = JSON.parse(
    runCli(
      ["plugin", "approve", "local-svc", "--plan-hash", planned.plan_hash, "--json", "--business", business, "--companion", companion],
      { APERTURE_HOME: home },
    ),
  );
  assert.equal(approved.status, "approved");
  assert.equal(approved.url, "http://127.0.0.1:19999/hook");
});

test("advisor output is hard-gated to nudge or hook.proposal", async () => {
  const dir = tempDir("ocerina-v02-advisor-");
  const script = writeExecutable(
    dir,
    "advisor.mjs",
    "process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({packets:[],proposals:[{kind:'nudge',summary:'safe'},{kind:'other',summary:'drop'},{kind:'nudge',summary:'network fetch'},{kind:'hook.proposal',secret:'x'}],provenance:[],cost_ms:0})));\n",
  );
  const item = manifest("advisor", "advisor", { kind: "stdio-oneshot", command: process.execPath, args: [script] });
  const result = await invokePlugin(item, { business_dir: dir, budget_ms: 1000 });
  assert.deepEqual(result.proposals, [{ kind: "nudge", summary: "safe" }]);
});

test("todo-watcher runs through plugin CLI and uninstall plan stays read-only", () => {
  const dir = tempDir("ocerina-v02-todo-");
  const business = path.join(dir, "business");
  const home = path.join(dir, "home");
  const plugins = path.join(home, "plugins");
  const companion = path.join(dir, "companion");
  fs.mkdirSync(path.join(business, "src"), { recursive: true });
  fs.mkdirSync(plugins, { recursive: true });
  fs.writeFileSync(path.join(business, "src", "todo.txt"), "TODO: ship\nFIXME: test\n", "utf8");
  fs.copyFileSync(path.join(root, "examples/plugins/todo-watcher/manifest.json"), path.join(plugins, "todo-watcher.json"));
  fs.copyFileSync(path.join(root, "examples/plugins/todo-watcher/index.mjs"), path.join(plugins, "index.mjs"));
  const out = JSON.parse(runCli(["plugin", "test", "todo-watcher", "--json", "--business", business, "--companion", companion], { APERTURE_HOME: home }));
  assert.ok(out.result.packets.some((packet) => packet.marker === "TODO"));
  assert.ok(out.result.packets.some((packet) => packet.marker === "FIXME"));
  const uninstall = JSON.parse(runCli(["uninstall", "--plan", "--business", business, "--companion", companion], { APERTURE_HOME: home }));
  assert.equal(uninstall.business_files_touched.length, 0);
  assert.equal(uninstall.plugins.length, 1);
  assert.equal(fs.existsSync(path.join(business, "src", "todo.txt")), true);
});

test("production modules stay within the 120 character packaging contract", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".mjs") && !file.endsWith(".test.mjs")) {
        fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
          if (line.length > 120) offenders.push(`${path.relative(root, file)}:${index + 1}`);
        });
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("production process spawn sites use windowsHide and never shell true", () => {
  const offenders = [];
  const spawnPattern = /\b(spawn|spawnSync|execFile|execFileSync)\s*\(/g;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".mjs") && !file.endsWith(".test.mjs")) {
        const source = fs.readFileSync(file, "utf8");
        let match;
        spawnPattern.lastIndex = 0;
        while ((match = spawnPattern.exec(source))) {
          let index = spawnPattern.lastIndex;
          let depth = 1;
          let quote = null;
          for (; index < source.length; index += 1) {
            const ch = source[index];
            if (quote) {
              if (ch === "\\") index += 1;
              else if (ch === quote) quote = null;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === "`") quote = ch;
            else if (ch === "(") depth += 1;
            else if (ch === ")" && --depth === 0) {
              index += 1;
              break;
            }
          }
          const call = source.slice(match.index, index);
          const lineNumber = source.slice(0, match.index).split(/\r?\n/).length;
          if (!/windowsHide\s*:\s*true/.test(call) || /shell\s*:\s*true/.test(call)) {
            offenders.push(`${path.relative(root, file)}:${lineNumber}`);
          }
          spawnPattern.lastIndex = index;
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("safe registered pipes are projected into start frames", () => {
  const dir = tempDir("ocerina-v02-frame-plugin-");
  const business = path.join(dir, "business");
  const home = path.join(dir, "home");
  const companion = path.join(dir, "companion");
  const plugins = path.join(home, "plugins");
  fs.mkdirSync(path.join(business, "src"), { recursive: true });
  fs.mkdirSync(plugins, { recursive: true });
  fs.writeFileSync(path.join(business, "src", "todo.txt"), "TODO: frame\n", "utf8");
  fs.copyFileSync(path.join(root, "examples/plugins/todo-watcher/manifest.json"), path.join(plugins, "todo.json"));
  fs.copyFileSync(path.join(root, "examples/plugins/todo-watcher/index.mjs"), path.join(plugins, "index.mjs"));
  const output = JSON.parse(
    runCli(
      ["start", "--json", "--budget-ms", "2000", "--business", business, "--companion", companion],
      { APERTURE_HOME: home },
    ),
  );
  assert.match(output.text, /plugin:todo-watcher:todo/);
  assert.match(output.text, /\[COMPONENT\] aperture on-demand:/);
  assert.equal(output.available_component.id, "aperture");
  assert.equal(output.available_component.mode, "on-demand");
});

test("small auto-plugin budget degrades to absence instead of bypassing the timeout", () => {
  const dir = tempDir("ocerina-v02-auto-plugin-timeout-");
  const business = path.join(dir, "business");
  const home = path.join(dir, "home");
  const companion = path.join(dir, "companion");
  const plugins = path.join(home, "plugins");
  fs.mkdirSync(business, { recursive: true });
  fs.mkdirSync(plugins, { recursive: true });
  const slowScript = writeExecutable(
    plugins,
    "slow.mjs",
    "setTimeout(() => process.stdout.write(JSON.stringify({packets:[{kind:'late',message:'late'}]," +
      "proposals:[],provenance:[],cost_ms:500}) + '\\n'), 500);\n",
  );
  fs.writeFileSync(
    path.join(plugins, "slow-safe.json"),
    JSON.stringify(manifest("slow-safe", "pipe", {
      kind: "stdio-oneshot", command: process.execPath, args: [slowScript],
    }, "none")),
    "utf8",
  );
  const output = JSON.parse(
    runCli(
      ["start", "--json", "--budget-ms", "30", "--business", business, "--companion", companion],
      { APERTURE_HOME: home },
    ),
  );
  assert.match(output.text, /\[ABSENCE\] degraded/);
  assert.match(output.text, /plugin:slow-safe:absence/);
});

test("non-none stdio plugin plan binds command, args, and cwd", async () => {
  const dir = tempDir("ocerina-v02-stdio-bind-");
  const companion = path.join(dir, "companion");
  const script = writeExecutable(
    dir,
    "writer.mjs",
    "process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({packets:[{ok:true}],proposals:[],provenance:[],cost_ms:1})));\n",
  );
  const item = manifest("local-tool", "pipe", { kind: "stdio-oneshot", command: process.execPath, args: [script] }, "local");
  const pending = pluginPlan(item, { companionDir: companion });
  approvePlugin(item, { companionDir: companion, planHash: pending.plan_hash, reason: "ok" });
  const ok = await invokePlugin(item, { business_dir: dir, budget_ms: 1000 }, { companionDir: companion });
  assert.equal(ok.packets[0].ok, true);
  const mutated = manifest("local-tool", "pipe", { kind: "stdio-oneshot", command: process.execPath, args: [script, "--extra"] }, "local");
  await assert.rejects(() => invokePlugin(mutated, { business_dir: dir, budget_ms: 1000 }, { companionDir: companion }));
});

test("cross-drive Windows business and companion paths are treated as disjoint", () => {
  assert.equal(isPathNestedOrSame("D:\\work\\repo", "C:\\Users\\demo\\.aperture\\vaults\\abc", path.win32, true), false);
  assert.equal(isPathNestedOrSame("D:\\work\\repo", "D:\\work\\repo\\sub", path.win32, true), true);
  assert.equal(isPathNestedOrSame("d:\\work\\repo", "D:\\Work\\Repo", path.win32, true), true);
});

