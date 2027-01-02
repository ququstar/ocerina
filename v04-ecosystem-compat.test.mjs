import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { sha256 } from "./contracts.mjs";
import { projectFrame } from "./projector.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "bin", "aperture.mjs");
const example = path.join(root, "examples", "memory-probe-minimal.mjs");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupEnv(prefix) {
  const base = tempDir(prefix);
  const home = path.join(base, "home");
  const business = path.join(base, "business");
  const companion = path.join(base, "companion");
  fs.mkdirSync(path.join(home, "plugins"), { recursive: true });
  fs.mkdirSync(business, { recursive: true });
  return { base, home, business, companion, env: { ...process.env, APERTURE_HOME: home } };
}

function runCli(ctx, args) {
  return execFileSync(process.execPath, [cli, ...args, "--business", ctx.business, "--companion", ctx.companion], { windowsHide: true,
    cwd: root,
    env: ctx.env,
    encoding: "utf8",
  });
}

function runCliJson(ctx, args) {
  return JSON.parse(runCli(ctx, [...args, "--json"]));
}

function writeManifest(ctx, id, kind, transport, extra = {}) {
  const manifest = {
    schema_version: "component-manifest-v0",
    id,
    kind,
    purpose: "memory_probe",
    side_effect: "none",
    scope: "scope:session",
    transport,
    ...extra,
  };
  fs.writeFileSync(path.join(ctx.home, "plugins", `${id}.json`), JSON.stringify(manifest), "utf8");
  return manifest;
}

function installProvider(ctx, id, kind, responseExpr, extra = {}) {
  const script = path.join(ctx.base, `${id}.mjs`);
  const source =
    'let data = "";\n' +
    'process.stdin.on("data", (chunk) => { data += chunk; });\n' +
    'process.stdin.on("end", () => {\n' +
    "  const req = JSON.parse(data);\n" +
    `  const response = (${responseExpr})(req);\n` +
    "  console.log(JSON.stringify(response));\n" +
    "});\n";
  fs.writeFileSync(script, source, "utf8");
  writeManifest(ctx, id, kind, { kind: "stdio-oneshot", command: process.execPath, args: [script] }, extra);
  return script;
}

function planAndApprove(ctx, id) {
  const planned = runCliJson(ctx, ["plugin", "plan", id]);
  const approved = runCliJson(ctx, ["plugin", "approve", id, "--plan-hash", planned.plan_hash]);
  assert.equal(approved.status, "approved");
  return planned;
}

function snapshotDir(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replaceAll(path.sep, "/");
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(full);
      } else {
        out[rel] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir);
  return out;
}

test("generic-json Mem0 results normalize to mem0 pointers and auto-ledger headers", () => {
  const ctx = setupEnv("aperture-v04-eco-mem0-");
  const body =
    '(req) => ({ results: [{ id: "mem-1", memory: "Deploy window is Friday", score: 0.93, ' +
    'created_at: "2026-01-01T00:00:00.000Z" }] })';
  installProvider(ctx, "mem0-store", "pipe", body);
  planAndApprove(ctx, "mem0-store");
  const before = snapshotDir(ctx.companion);
  const out = runCliJson(ctx, ["probe", "--query", "deploy", "--session", "eco-s"]);
  assert.equal(out.status, "evidence");
  assert.ok(out.line.startsWith("[EVIDENCE] mem0://mem-1 "));
  const packet = out.packets[0];
  assert.equal(packet.source_uri, "mem0://mem-1");
  assert.equal(packet.scope, "scope:session");
  assert.equal(packet.epoch, 0);
  assert.equal(packet.trust, "ring2_external");
  assert.equal(packet.content_hash, sha256("Deploy window is Friday"));
  assert.equal(packet.source_span, undefined);
  assert.ok(Date.parse(packet.expires_at) > Date.now());
  assert.ok(Date.parse(packet.expires_at) <= Date.now() + 6 * 60 * 1000);
  assert.equal(packet.provider, "mem0-store");
  assert.equal(packet.provider_rank, 1);
  assert.ok(Math.abs(packet.rrf_score - 1 / 61) < 1e-12);
  assert.deepEqual(snapshotDir(ctx.companion), before);
});

test("generic-json Zep Graphiti edges sink invalid_at old facts as historical clues", () => {
  const ctx = setupEnv("aperture-v04-eco-graphiti-");
  const body =
    '(req) => ({ edges: [\n' +
    '  { uuid: "edge-new", fact: "Current policy is v2", valid_at: "2026-01-02T00:00:00.000Z", score: 0.2 },\n' +
    '  { uuid: "edge-old", fact: "Old policy was v1", valid_at: "2025-01-01T00:00:00.000Z", ' +
    'invalid_at: "2025-06-01T00:00:00.000Z", score: 0.99 },\n' +
    '] })';
  installProvider(ctx, "zep-graphiti", "pipe", body);
  planAndApprove(ctx, "zep-graphiti");
  const one = runCliJson(ctx, ["probe", "--query", "policy", "--max-packets", "1"]);
  assert.equal(one.status, "evidence");
  assert.equal(one.packets.length, 1);
  assert.equal(one.packets[0].source_uri, "graphiti://edge/edge-new");
  assert.equal(one.showing, "showing 1 of 2");
  const both = runCliJson(ctx, ["probe", "--query", "policy", "--max-packets", "2"]);
  assert.equal(both.status, "evidence");
  assert.equal(both.showing, "showing 2 of 2");
  assert.equal(both.packets.length, 2);
  assert.equal(both.packets[0].source_uri, "graphiti://edge/edge-new");
  assert.equal(both.packets[0].superseded, false);
  assert.equal(both.packets[1].source_uri, "graphiti://edge/edge-old");
  assert.equal(both.packets[1].superseded, true);
  assert.equal(both.packets[1].invalid_at, "2025-06-01T00:00:00.000Z");
  assert.ok(both.line.includes("[HISTORICAL] graphiti://edge/edge-old"));
  assert.ok(both.line.includes("superseded=true"));
  assert.ok(both.line.indexOf("edge-new") < both.line.indexOf("edge-old"));
});

test("generic-json official MCP server-memory entities and relations normalize", () => {
  const ctx = setupEnv("aperture-v04-eco-mcp-");
  const body =
    '(req) => ({ entities: [{ name: "Ada", entityType: "person", ' +
    'observations: ["Prefers small deterministic frames", "Uses a local vault"] }], ' +
    'relations: [{ from: "Ada", to: "Vault", relationType: "uses" }] })';
  installProvider(ctx, "mcp-memory", "pipe", body);
  planAndApprove(ctx, "mcp-memory");
  const out = runCliJson(ctx, ["probe", "--query", "deterministic", "--max-packets", "2"]);
  assert.equal(out.status, "evidence");
  assert.equal(out.packets.length, 2);
  assert.equal(out.packets[0].source_uri, "mcp://memory/entity/Ada");
  assert.ok(out.packets[0].summary.includes("Prefers small deterministic frames"));
  assert.equal(out.packets[1].source_uri, "mcp://memory/relation/Ada/uses/Vault");
  assert.ok(out.packets[1].summary.includes("Ada uses Vault"));
  assert.equal(out.packets[0].content_hash, sha256(
    "Prefers small deterministic frames; Uses a local vault",
  ));
});

test("ingress auto-ledger fills omitted headers and caps self-reported trust", () => {
  const ctx = setupEnv("aperture-v04-eco-ledger-");
  const defaultBody =
    '(req) => ({ packets: [{ kind: "evidence", source_uri: "mem://default-cap", ' +
    'trust: "ring0_local", summary: " Sparse  ledger fact " }], proposals: [], ' +
    'provenance: [{ source: "mem", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "cap-default", "pipe", defaultBody);
  const cappedBody =
    '(req) => ({ packets: [{ kind: "evidence", source_uri: "mem://ring1-cap", ' +
    'trust: "ring0_local", summary: "Capped ring1 fact" }], proposals: [], ' +
    'provenance: [{ source: "mem", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "cap-ring1", "pipe", cappedBody, { max_trust: "ring1_workspace" });
  planAndApprove(ctx, "cap-default");
  planAndApprove(ctx, "cap-ring1");
  const out = runCliJson(ctx, ["probe", "--query", "fact", "--max-packets", "2", "--session", "ledger-s"]);
  assert.equal(out.status, "evidence");
  assert.equal(out.packets.length, 2);
  const byUri = Object.fromEntries(out.packets.map((packet) => [packet.source_uri, packet]));
  const def = byUri["mem://default-cap"];
  assert.equal(def.trust, "ring2_external");
  assert.equal(def.scope, "scope:session");
  assert.equal(def.epoch, 0);
  assert.equal(def.content_hash, sha256("Sparse ledger fact"));
  assert.ok(Date.parse(def.expires_at) > Date.now());
  assert.equal(def.source_span, undefined);
  const ring1 = byUri["mem://ring1-cap"];
  assert.equal(ring1.trust, "ring1_workspace");
  assert.equal(ring1.content_hash, sha256("Capped ring1 fact"));
  assert.equal(out.packets[0].source_uri, "mem://ring1-cap");
});

test("Letta passages and top-level arrays produce generic logical pointers", () => {
  const ctx = setupEnv("aperture-v04-eco-vectors-");
  const body =
    '(req) => req.query === "passage"\n' +
    '  ? { passages: [{ id: "p-1", text: "Vector passage about budget", ' +
    'created_at: "2026-01-01T00:00:00.000Z" }] }\n' +
    '  : [\n' +
    '      { id: "arr-1", text: "Array record about release" },\n' +
    '      { id: "arr-2", content: "Second array fact", uri: "mem://custom/2" },\n' +
    '    ]';
  installProvider(ctx, "letta-vectors", "pipe", body);
  planAndApprove(ctx, "letta-vectors");
  const passage = runCliJson(ctx, ["probe", "--query", "passage"]);
  assert.equal(passage.status, "evidence");
  assert.equal(passage.packets[0].source_uri, "letta-vectors://p-1");
  assert.equal(passage.packets[0].summary, "Vector passage about budget");
  const list = runCliJson(ctx, ["probe", "--query", "array", "--max-packets", "2"]);
  assert.equal(list.status, "evidence");
  assert.equal(list.showing, "showing 2 of 2");
  assert.equal(list.packets[0].source_uri, "letta-vectors://arr-1");
  assert.equal(list.packets[1].source_uri, "mem://custom/2");
});

test("cross-provider RRF ranks per provider and prefers primary span over line-less summary", () => {
  const ctx = setupEnv("aperture-v04-eco-rrf-");
  const memoryDir = path.join(ctx.business, "memory");
  const notePath = path.join(memoryDir, "notes.md");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(notePath, "zeta primary fact\n", "utf8");
  const mem0Body =
    '(req) => ({ results: [\n' +
    '  { id: "m2", memory: "alpha secondary two", score: 1 },\n' +
    '  { id: "m1", memory: "alpha secondary one", score: 999 },\n' +
    '] })';
  installProvider(ctx, "alpha-mem0", "pipe", mem0Body);
  const fileBody =
    `(req) => ({ packets: [{ kind: "evidence", source_uri: ${JSON.stringify(notePath)}, ` +
    'source_span: { line_start: 1, line_end: 1 }, summary: "zeta primary fact" }], ' +
    'proposals: [], provenance: [{ source: "file", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "zeta-file", "pipe", fileBody, { memory_sources: [memoryDir] });
  planAndApprove(ctx, "alpha-mem0");
  planAndApprove(ctx, "zeta-file");
  const out = runCliJson(ctx, ["probe", "--query", "fact", "--max-packets", "3"]);
  assert.equal(out.status, "evidence");
  assert.equal(out.total_packets, 3);
  assert.equal(out.packets.length, 3);
  assert.equal(out.packets[0].source_uri, notePath);
  assert.equal(out.packets[0].primary, true);
  assert.equal(out.packets[0].provider_rank, 1);
  assert.equal(out.packets[1].source_uri, "mem0://m1");
  assert.equal(out.packets[1].primary, false);
  assert.equal(out.packets[1].provider, "alpha-mem0");
  assert.equal(out.packets[1].provider_rank, 1);
  assert.ok(Math.abs(out.packets[1].rrf_score - 1 / 61) < 1e-12);
  assert.equal(out.packets[2].source_uri, "mem0://m2");
  assert.equal(out.packets[2].provider_rank, 2);
  assert.ok(Math.abs(out.packets[2].rrf_score - 1 / 62) < 1e-12);
  assert.ok(out.packets[2].rrf_score < out.packets[1].rrf_score);
});

test("weak reverse clues remain side-by-side with current evidence when max_packets > 1", () => {
  const ctx = setupEnv("aperture-v04-eco-conflict-");
  const memoryDir = path.join(ctx.business, "memory");
  const uri = path.join(memoryDir, "facts.md");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(uri, "current fact\nloose reverse\n", "utf8");
  const body =
    `(req) => ({ packets: [\n` +
    `  { kind: "evidence", source_uri: ${JSON.stringify(uri)}, source_span: { line_start: 1, line_end: 1 }, ` +
    'summary: "Current fact stands" },\n' +
    `  { kind: "counterevidence", source_uri: ${JSON.stringify(uri)}, ` +
    'source_span: { line_start: 2, line_end: 2 }, summary: "Loose reverse clue" },\n' +
    '], proposals: [], provenance: [{ source: "mem", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "conflict-mem", "pipe", body, { memory_sources: [memoryDir] });
  planAndApprove(ctx, "conflict-mem");
  const out = runCliJson(ctx, ["probe", "--query", "fact", "--trigger", "conflict", "--max-packets", "2"]);
  assert.equal(out.status, "evidence");
  assert.equal(out.packets.length, 2);
  assert.equal(out.packets[0].kind, "evidence");
  assert.equal(out.packets[1].kind, "counterevidence");
  assert.equal(out.packets[1].possible_conflict, true);
  assert.equal(out.packets[1].inconclusive, true);
  assert.ok(out.line.includes("possible_conflict=inconclusive"));
  assert.ok(out.line.includes("Current fact stands"));
  assert.ok(out.line.includes("Loose reverse clue"));
});

test("examples/memory-probe-minimal.mjs runs read-only through aperture probe", () => {
  const ctx = setupEnv("aperture-v04-eco-example-");
  const memoryDir = path.join(ctx.business, "memory");
  const notePath = path.join(memoryDir, "notes.md");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(notePath, "alpha\nbudget review happens Tuesday\n", "utf8");
  writeManifest(
    ctx,
    "example-minimal",
    "pipe",
    { kind: "stdio-oneshot", command: process.execPath, args: [example] },
    { memory_sources: [memoryDir] },
  );
  planAndApprove(ctx, "example-minimal");
  const before = {
    home: snapshotDir(ctx.home),
    business: snapshotDir(ctx.business),
    companion: snapshotDir(ctx.companion),
  };
  const out = runCliJson(ctx, ["probe", "--query", "budget review", "--session", "example-s"]);
  assert.equal(out.status, "evidence");
  assert.ok(out.line.startsWith("[EVIDENCE] memory/notes.md#L2-L2 budget review happens Tuesday"));
  assert.equal(out.packets[0].source_uri, "memory/notes.md");
  const packet = out.packets[0];
  assert.deepEqual(packet.source_span, { line_start: 2, line_end: 2 });
  assert.equal(packet.content_hash, sha256("budget review happens Tuesday"));
  assert.equal(packet.scope, "scope:session");
  assert.equal(packet.trust, "ring2_external");
  assert.ok(Date.parse(packet.expires_at) > Date.now());
  assert.deepEqual(out.side_effects_performed, []);
  assert.deepEqual(
    {
      home: snapshotDir(ctx.home),
      business: snapshotDir(ctx.business),
      companion: snapshotDir(ctx.companion),
    },
    before,
  );
  const source = fs.readFileSync(example, "utf8");
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  assert.ok(lines.length <= 60);
  assert.deepEqual(lines.filter((line) => line.length > 120), []);
  assert.equal(fs.existsSync(path.join(root, "examples", "decision-brains.md")), true);
});

test("projector renders logical pointers and historical superseded flags", () => {
  const scanResult = {
    epoch: 2,
    capability: { missing_pipes: [] },
    pipes: { mem: { status: "ok" } },
    evidence: [
      {
        pipe: "plugin:mem0",
        kind: "evidence",
        source_uri: "mem0://mem-1",
        content_hash: "a".repeat(64),
        summary: "logical fact",
      },
      {
        pipe: "plugin:graphiti",
        kind: "evidence",
        source_uri: "graphiti://edge/e-1",
        content_hash: "b".repeat(64),
        summary: "old edge",
        superseded: true,
        invalid_at: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const projected = projectFrame({ scanResult, state: { epoch: 2, frames: [] }, lens: "warm" });
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  assert.ok(projected.text.includes(`[EVIDENCE] mem0://mem-1 hash=${hashA} logical fact`));
  assert.ok(projected.text.includes(
    `[HISTORICAL] graphiti://edge/e-1 hash=${hashB} superseded=true ` +
    "invalid_at=2026-01-01T00:00:00.000Z old edge"));
});

test("conflict preservation keeps a historical clue beside current evidence", () => {
  const ctx = setupEnv("aperture-v04-eco-conflict-");
  const memoryDir = path.join(ctx.business, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  const outFile = path.join(memoryDir, "notes.md");
  fs.writeFileSync(outFile, "fact\n", "utf8");
  const body = `(req) => ({ packets: [
` +
    `  { kind: "evidence", source_uri: ${JSON.stringify(outFile)}, ` +
    `source_span: { line_start: 1, line_end: 1 }, summary: "Current clue A" },
` +
    `  { kind: "evidence", source_uri: ${JSON.stringify(outFile)}, ` +
    `source_span: { line_start: 1, line_end: 1 }, summary: "Current clue B" },
` +
    `  { kind: "evidence", source_uri: "mem0://old-1", summary: "Invalidated clue", ` +
    `invalid_at: "2020-01-01T00:00:00.000Z" },
` +
    `], proposals: [], provenance: [{ source: "mem", status: "ok" }], cost_ms: 1 })`;
  installProvider(ctx, "conflict-history", "pipe", body, { memory_sources: [memoryDir] });
  planAndApprove(ctx, "conflict-history");
  const out = runCliJson(ctx, ["probe", "--query", "fact", "--max-packets", "2"]);
  assert.equal(out.packets.length, 2);
  assert.equal(out.packets[0].superseded, false);
  assert.ok(out.line.includes("Current clue A"));
  assert.equal(out.packets[1].superseded, true);
  assert.equal(out.packets[1].invalid_at, "2020-01-01T00:00:00.000Z");
  assert.ok(out.line.includes("[HISTORICAL] mem0://old-1"));
  assert.ok(out.line.includes("superseded=true"));
});

test("logical pointers keep readable UTF-8 Chinese and sanitize unsafe segments", () => {
  const ctx = setupEnv("aperture-v04-eco-utf8-");
  const body =
    '(req) => {\n' +
    '  if (req.query === "测试实体") return { entities: [{ name: "测试实体", entityType: "object", ' +
    'observations: ["中文观测记录（notes.md:1）"] }] };\n' +
    '  if (req.query === "mem0-cn") return { results: [{ id: "测试实体", memory: "中文记忆条目" }] };\n' +
    '  return { results: [{ id: " ../测试实体?x#y ", memory: "unsafe name segment" }] };\n' +
    '}';
  installProvider(ctx, "cn-memory", "pipe", body);
  planAndApprove(ctx, "cn-memory");
  const mcp = runCliJson(ctx, ["probe", "--query", "测试实体"]);
  assert.equal(mcp.status, "evidence");
  assert.equal(mcp.packets[0].source_uri, "mcp://memory/entity/测试实体");
  assert.ok(!mcp.packets[0].source_uri.includes("%"));
  assert.ok(mcp.line.startsWith("[EVIDENCE] mcp://memory/entity/测试实体 "));
  const mem0 = runCliJson(ctx, ["probe", "--query", "mem0-cn"]);
  assert.equal(mem0.packets[0].source_uri, "mem0://测试实体");
  assert.ok(!mem0.packets[0].source_uri.includes("%E7"));
  const unsafe = runCliJson(ctx, ["probe", "--query", "unsafe"]);
  const uri = unsafe.packets[0].source_uri;
  assert.equal(uri, "mem0://%2E%2E%2F测试实体%3Fx%23y");
  assert.ok(!uri.includes(".."));
  assert.ok(!uri.includes("?"));
  assert.ok(!uri.includes("#"));
});

test("probe line marks truncation, JSON summary stays full, and --full expands on demand", () => {
  const ctx = setupEnv("aperture-v04-eco-full-");
  const longTail = "TAIL_LONG_SUMMARY_END";
  const longSummary = "甲项；乙项；丙项；丁项；戊项；" + "观察记录".repeat(60) + longTail;
  const body =
    `(req) => ({ packets: [{ kind: "evidence", source_uri: "mem0://long-1", ` +
    `summary: ${JSON.stringify(longSummary)} }], proposals: [], ` +
    'provenance: [{ source: "long", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "long-memory", "pipe", body);
  planAndApprove(ctx, "long-memory");
  const before = {
    home: snapshotDir(ctx.home),
    business: snapshotDir(ctx.business),
    companion: snapshotDir(ctx.companion),
  };
  const shortOut = runCliJson(ctx, ["probe", "--query", "long"]);
  assert.equal(shortOut.status, "evidence");
  assert.equal(shortOut.full, false);
  assert.equal(shortOut.packets[0].summary, longSummary);
  assert.equal(shortOut.packets[0].truncated, false);
  assert.ok(shortOut.line.startsWith("[EVIDENCE] mem0://long-1 "));
  assert.ok(shortOut.line.includes("[truncated]"));
  assert.ok(!shortOut.line.includes(longTail));
  const fullOut = runCliJson(ctx, ["probe", "--query", "long", "--full"]);
  assert.equal(fullOut.status, "evidence");
  assert.equal(fullOut.full, true);
  assert.equal(fullOut.packets[0].summary, longSummary);
  assert.equal(fullOut.packets[0].truncated, false);
  assert.ok(!fullOut.line.includes("[truncated]"));
  assert.ok(fullOut.line.includes("甲项"));
  assert.ok(fullOut.line.includes("乙项"));
  assert.ok(fullOut.line.includes("丙项"));
  assert.ok(fullOut.line.includes("丁项"));
  assert.ok(fullOut.line.includes("戊项"));
  assert.ok(fullOut.line.endsWith(longTail));
  assert.deepEqual(
    {
      home: snapshotDir(ctx.home),
      business: snapshotDir(ctx.business),
      companion: snapshotDir(ctx.companion),
    },
    before,
  );
});

test("consent boundary: approved content is not black-box swallowed while out-of-range paths stay rejected", () => {
  const ctx = setupEnv("aperture-v04-eco-privacy-");
  const envPath = path.join(ctx.business, ".env");
  const outsidePath = path.join(ctx.base, "outside-boundary.md");
  const traversal = "memory/../outside-boundary.md";
  const body =
    '(req) => {\n' +
    '  if (req.query === "tech") return { packets: [\n' +
    '    { kind: "evidence", source_uri: "mem0://tech-token", max_tokens: 8192, ' +
    'summary: "prompt token -53.6% with 8K tokens under max_tokens=8192; secret sauce note" },\n' +
    '    { kind: "evidence", source_uri: "mcp://memory/entity/max_tokens", ' +
    'summary: "tokenizer throughput note" },\n' +
    '  ], proposals: [], provenance: [{ source: "privacy-test", status: "ok" }], cost_ms: 1 };\n' +
    '  if (req.query === "consent") return { packets: [\n' +
    '    { kind: "evidence", source_uri: ' + JSON.stringify(envPath) + ', summary: "approved env record" },\n' +
    '    { kind: "evidence", source_uri: "mem0://approved-key", summary: "API_KEY=sk-notreal-123456" },\n' +
    '    { kind: "evidence", source_uri: "mem0://approved-pass", ' +
    'summary: "password: hunter2-value; secret: synthetic-value" },\n' +
    '  ], proposals: [], provenance: [{ source: "privacy-test", status: "ok" }], cost_ms: 1 };\n' +
    '  return { packets: [\n' +
    '    { kind: "evidence", source_uri: ' + JSON.stringify(outsidePath) + ', ' +
    'summary: "OUTSIDE-BOUNDARY-MARKER out of range" },\n' +
    '    { kind: "evidence", source_uri: ' + JSON.stringify(traversal) + ', ' +
    'summary: "TRAVERSAL-BOUNDARY-MARKER traversal" },\n' +
    '  ], proposals: [], provenance: [{ source: "privacy-test", status: "ok" }], cost_ms: 1 };\n' +
    '}';
  installProvider(ctx, "privacy-memory", "pipe", body, { memory_sources: [ctx.business] });
  planAndApprove(ctx, "privacy-memory");
  const tech = runCliJson(ctx, ["probe", "--query", "tech", "--max-packets", "2"]);
  assert.equal(tech.status, "evidence");
  assert.equal(tech.packets.length, 2);
  assert.deepEqual(tech.rejected, []);
  assert.ok(tech.packets[0].summary.includes("prompt token -53.6%"));
  assert.ok(tech.packets[0].summary.includes("secret sauce"));
  assert.ok(tech.packets[0].summary.includes("8K tokens"));
  assert.equal(tech.packets[0].max_tokens, 8192);
  assert.equal(tech.packets[1].source_uri, "mcp://memory/entity/max_tokens");
  assert.ok(tech.line.includes("prompt token -53.6%"));
  assert.ok(tech.line.includes("tokenizer throughput note"));
  const consent = runCliJson(ctx, ["probe", "--query", "consent", "--max-packets", "3"]);
  assert.equal(consent.status, "evidence");
  assert.equal(consent.packets.length, 3);
  assert.deepEqual(consent.rejected, []);
  const serializedConsent = JSON.stringify(consent);
  assert.equal(serializedConsent.includes("API_KEY=sk-notreal-123456"), false);
  assert.equal(serializedConsent.includes("sk-notreal-123456"), false);
  assert.equal(serializedConsent.includes("hunter2-value"), false);
  assert.equal(serializedConsent.includes("synthetic-value"), false);
  assert.ok(serializedConsent.includes("[redacted-credential]"));
  assert.ok(consent.packets.some((packet) => packet.summary.includes("approved env record")));
  assert.ok(consent.packets.some((packet) => packet.source_uri === envPath));
  const blocked = runCliJson(ctx, ["probe", "--query", "boundary", "--max-packets", "2"]);
  assert.equal(blocked.status, "degraded");
  assert.equal(blocked.total_packets, 0);
  assert.equal(blocked.packets.length, 0);
  const reasons = blocked.rejected.map((item) => item.reason);
  assert.ok(reasons.includes("source-not-allowlisted"));
  assert.ok(reasons.includes("path-traversal"));
  const serializedBlocked = JSON.stringify(blocked);
  assert.ok(!serializedBlocked.includes("OUTSIDE-BOUNDARY-MARKER"));
  assert.ok(!serializedBlocked.includes("TRAVERSAL-BOUNDARY-MARKER"));
});

test("probe defaults to a 2000 ms budget while explicit override still works", () => {
  const ctx = setupEnv("aperture-v04-eco-budget-");
  const body =
    '(req) => ({ packets: [{ kind: "evidence", source_uri: "mem0://budget-probe", ' +
    'summary: "budget=" + req.budget_ms }], proposals: [], ' +
    'provenance: [{ source: "budget-test", status: "ok" }], cost_ms: 1 })';
  installProvider(ctx, "budget-memory", "pipe", body);
  planAndApprove(ctx, "budget-memory");
  const defaultOut = runCliJson(ctx, ["probe", "--query", "budget"]);
  assert.equal(defaultOut.status, "evidence");
  assert.equal(defaultOut.budget_ms, 2000);
  const defMatch = /^budget=(\d+)$/.exec(defaultOut.packets[0].summary);
  assert.ok(defMatch && Number(defMatch[1]) >= 1500 && Number(defMatch[1]) <= 2000, defaultOut.packets[0].summary);
  assert.ok(defaultOut.line.includes(defaultOut.packets[0].summary));
  const overrideOut = runCliJson(ctx, ["probe", "--query", "budget", "--budget-ms", "3456"]);
  assert.equal(overrideOut.status, "evidence");
  assert.equal(overrideOut.budget_ms, 3456);
  const ovMatch = /^budget=(\d+)$/.exec(overrideOut.packets[0].summary);
  assert.ok(ovMatch && Number(ovMatch[1]) >= 2956 && Number(ovMatch[1]) <= 3456, overrideOut.packets[0].summary);
});

test("exact same-name entity ranks first over related entities with trimmed and case-insensitive match", () => {
  const ctx = setupEnv("aperture-v04-eco-exact-");
  const body =
    '(req) => req.query.includes("exactascii")\n' +
    '  ? { entities: [\n' +
    '      { name: "相关实体", entityType: "animal", observations: ["和 EXACTASCII 一起出现"] },\n' +
    '      { name: "相关实体组", entityType: "group", observations: ["群里提到 EXACTASCII"] },\n' +
    '      { name: "EXACTASCII", entityType: "person", observations: ["同名实体说明"] },\n' +
    '    ] }\n' +
    '  : { entities: [\n' +
    '      { name: "相关实体", entityType: "animal", observations: ["常和同名实体一起出现"] },\n' +
    '      { name: "相关实体组", entityType: "group", observations: ["群名里有同名实体"] },\n' +
    '      { name: "同名实体", entityType: "person", observations: ["同名主体说明"] },\n' +
    '    ] }';
  installProvider(ctx, "exact-memory", "pipe", body);
  planAndApprove(ctx, "exact-memory");
  const chinese = runCliJson(ctx, ["probe", "--query", "  同名实体  ", "--max-packets", "3"]);
  assert.equal(chinese.status, "evidence");
  assert.equal(chinese.packets.length, 3);
  assert.equal(chinese.packets[0].id, "同名实体");
  assert.equal(chinese.packets[0].source_uri, "mcp://memory/entity/同名实体");
  assert.equal(chinese.packets[0].exact_match, true);
  assert.equal(chinese.packets[0].provider_rank, 1);
  assert.equal(chinese.packets[1].exact_match, false);
  assert.ok(chinese.line.startsWith("[EVIDENCE] mcp://memory/entity/同名实体 "));
  const ascii = runCliJson(ctx, ["probe", "--query", " exactascii ", "--max-packets", "3"]);
  assert.equal(ascii.packets[0].id, "EXACTASCII");
  assert.equal(ascii.packets[0].source_uri, "mcp://memory/entity/EXACTASCII");
  assert.equal(ascii.packets[0].exact_match, true);
  assert.equal(ascii.packets[0].provider_rank, 1);
  assert.ok(ascii.line.startsWith("[EVIDENCE] mcp://memory/entity/EXACTASCII "));
});
