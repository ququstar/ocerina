#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSensitiveTarget, pathInside } from "../m2-policy.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "aperture.mjs");
const ENABLE_VAULT_TOOLS = process.argv.includes("--vault-tools")
  || process.env.APERTURE_MCP_VAULT_TOOLS === "1";
const ALLOW_EXTERNAL = process.argv.includes("--allow-external")
  || process.env.APERTURE_MCP_ALLOW_EXTERNAL === "1";

const VAULT_TOOLS = [
  {
    name: "aperture_vault_discover",
    description: "Read-only metadata discovery of local git/companion vaults without indexing content or switching.",
    inputSchema: {
      type: "object",
      properties: {
        spec: { type: "string" },
        vaults: { type: "array", items: { type: "string" } },
        home_vault: { type: "string" },
      },
    },
  },
  {
    name: "aperture_vault_list",
    description: "Filter metadata-only vault descriptors from a registry file without reading vault content.",
    inputSchema: {
      type: "object",
      properties: {
        registry: { type: "string" },
        kind: { type: "string" },
        status: { type: "string" },
        allowed_scopes: { type: "array", items: { type: "string" } },
        trust: { type: "string" },
      },
      required: ["registry"],
    },
  },
  {
    name: "aperture_vault_propose",
    description: "Deterministically rank 1-to-3 hop reference-only route candidates without switching active vault.",
    inputSchema: {
      type: "object",
      properties: {
        registry: { type: "string" },
        from: { type: "string" },
        dims: { type: "array", items: { type: "string" } },
        kind: { type: "string" },
        reason: { type: "string" },
        epoch: { type: "number" },
        max_hops: { type: "number" },
        allowed_scopes: { type: "array", items: { type: "string" } },
        trust: { type: "string" },
        revoked_vaults: { type: "array", items: { type: "string" } },
      },
      required: ["registry", "from"],
    },
  },
  {
    name: "aperture_vault_validate",
    description: "Run deterministic hard-gate validation on a RouteProposal JSON without switching active vault.",
    inputSchema: {
      type: "object",
      properties: {
        registry: { type: "string" },
        proposal: { type: "object" },
        from: { type: "string" },
        epoch: { type: "number" },
        max_hops: { type: "number" },
        allowed_scopes: { type: "array", items: { type: "string" } },
        trust: { type: "string" },
        revoked_vaults: { type: "array", items: { type: "string" } },
        revoked_routes: { type: "array", items: { type: "string" } },
      },
      required: ["registry", "proposal"],
    },
  },
  {
    name: "aperture_vault_assemble",
    description: "Read-only hard-gated shadow assembly across admitted vaults only; degrades to home on gate failure.",
    inputSchema: {
      type: "object",
      properties: {
        registry: { type: "string" },
        proposal: { type: "object" },
        from: { type: "string" },
        query: { type: "string" },
        epoch: { type: "number" },
        allowed_scopes: { type: "array", items: { type: "string" } },
        trust: { type: "string" },
        revoked_vaults: { type: "array", items: { type: "string" } },
        budget_tokens: { type: "number" },
        max_packets: { type: "number" },
      },
      required: ["registry", "from"],
    },
  },
];

const BASE_TOOLS = [
  {
    name: "aperture_start",
    description:
      "Use when context is needed after compaction, on drift or before critical writes. " +
      "Expanded frames include new watch deltas. No per-turn check-in is required.",
    inputSchema: {
      type: "object",
      properties: {
        business: { type: "string" },
        session: { type: "string" },
        mode: { type: "string", enum: ["default", "focus_only", "breath"] },
        after_compact: { type: "boolean" },
        deep_call: { type: "boolean" },
        lens: { type: "string", enum: ["warm", "cold"] },
        max_tokens: { type: "number" },
        force: { type: "boolean" },
      },
    },
  },
  {
    name: "aperture_check",
    description:
      "Check vault consistency, gate and watcher liveness on demand. Degraded mode supports local open/check.",
    inputSchema: { type: "object", properties: { business: { type: "string" } } },
  },
  {
    name: "aperture_open",
    description:
      "Search with query first. Expand a hit with target. The CLI can record a receipt via open <id> --record-receipt.",
    inputSchema: {
      type: "object",
      properties: {
        business: { type: "string" },
        target: { type: "string" },
        query: { type: "string" },
        session: { type: "string" },
        list: { type: "boolean" },
      },
    },
  },
  {
    name: "aperture_ingest",
    description:
      "Record lifecycle or PreCompact checkpoints in the companion vault. Routine turns require no manual logging.",
    inputSchema: {
      type: "object",
      properties: { business: { type: "string" }, payload: {} },
      required: ["payload"],
    },
  },
];

const TOOLS = ENABLE_VAULT_TOOLS ? [...BASE_TOOLS, ...VAULT_TOOLS] : BASE_TOOLS;

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function runCli(args, { input = null, timeoutMs = 30000, extraEnv = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(stderr.trim() || `CLI exited with code ${code}`));
      else resolve(stdout.trim());
    });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

const ALLOWED_ROOTS = (process.env.APERTURE_MCP_ALLOWED_ROOTS ?? "")
  .split(path.delimiter)
  .map((item) => item.trim())
  .filter(Boolean)
  .map((item) => path.resolve(item));

function nearestExisting(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const lstat = fs.lstatSync(cur);
      if (lstat.isSymbolicLink() && !fs.existsSync(cur)) return null;
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

function safeMcpPath(raw, label, { requireWorkspace = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!text || text.includes("\u0000")) throw new Error(`${label} denied: invalid path`);
  const resolved = path.resolve(text);
  if (isSensitiveTarget(resolved)) throw new Error(`${label} denied: sensitive path`);
  const existing = nearestExisting(resolved);
  if (!existing) throw new Error(`${label} denied: dangling or unresolvable path`);
  let realExisting;
  try {
    realExisting = fs.realpathSync(existing);
  } catch {
    throw new Error(`${label} denied: dangling or unresolvable path`);
  }
  if (isSensitiveTarget(realExisting)) {
    throw new Error(`${label} denied: sensitive path`);
  }
  const roots = ALLOWED_ROOTS.length
    ? ALLOWED_ROOTS
    : (requireWorkspace && !ALLOW_EXTERNAL ? [path.resolve(process.cwd())] : []);
  if (roots.length) {
    const allowed = roots.some((root) => {
      if (!fs.existsSync(root)) return false;
      try { return pathInside(fs.realpathSync(root), realExisting); } catch { return false; }
    });
    if (!allowed) throw new Error(`${label} denied: outside workspace root`);
  }
  return resolved;
}

function sanitizeMcpError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? "tool error");
  if (/Unexpected token|is not valid JSON|Unexpected end of JSON|JSON\.parse/i.test(raw)) {
    return "invalid JSON input";
  }
  if (/\bEISDIR\b/i.test(raw)) return "invalid path: expected readable file";
  if (/\bENOENT\b/i.test(raw)) return "file not found";
  return raw.split(/\r?\n/)[0].slice(0, 200);
}

function vaultEnv() {
  if (ALLOW_EXTERNAL) return null;
  const roots = ALLOWED_ROOTS.length ? ALLOWED_ROOTS : [path.resolve(process.cwd())];
  return { APERTURE_MCP_WORKSPACE_ROOTS: roots.join(path.delimiter) };
}

function appendBusiness(args, business) {
  if (typeof business === "string" && business) args.push("--business", safeMcpPath(business, "business"));
}

function parseCliOutput(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

async function callTool(name, input = {}) {
  const params = input && typeof input === "object" ? input : {};
  const args = [];
  if (name === "aperture_start") {
    args.push("start", "--json");
    appendBusiness(args, params.business);
    if (params.session) args.push("--session", String(params.session));
    if (params.mode) args.push("--mode", String(params.mode));
    if (params.lens) args.push("--lens", String(params.lens));
    if (Number.isFinite(params.max_tokens)) args.push("--max-tokens", String(params.max_tokens));
    if (params.after_compact) args.push("--after-compact");
    if (params.deep_call) args.push("--deep-call");
    if (params.force) args.push("--force");
    return parseCliOutput(await runCli(args));
  }
  if (name === "aperture_check") {
    args.push("check");
    appendBusiness(args, params.business);
    return parseCliOutput(await runCli(args));
  }
  if (name === "aperture_open") {
    args.push("open");
    appendBusiness(args, params.business);
    if (params.target) {
      const target = String(params.target);
      if (target.startsWith("-")) throw new Error("target must not start with '-'");
      args.push(target);
    }
    if (params.query) args.push("--query", String(params.query));
    if (params.session) args.push("--session", String(params.session));
    if (params.list) args.push("--list");
    return parseCliOutput(await runCli(args));
  }
  if (name === "aperture_ingest") {
    args.push("ingest-hook");
    appendBusiness(args, params.business);
    const payload = Array.isArray(params.payload) ? params.payload : [params.payload];
    const inputText = `${payload.map((item) => JSON.stringify(item)).join("\n")}\n`;
    const text = await runCli(args, { input: inputText });
    return { records: text.split(/\r?\n/).filter(Boolean).map(parseCliOutput) };
  }
  if (name === "aperture_vault_discover") {
    args.push("vault", "discover", "--json");
    if (params.spec) args.push("--spec", safeMcpPath(params.spec, "spec", { requireWorkspace: true }));
    for (const v of params.vaults ?? []) {
      const raw = String(v);
      const eq = raw.indexOf("=");
      if (eq > 0) safeMcpPath(raw.slice(eq + 1).trim(), "vault", { requireWorkspace: true });
      args.push("--vault", raw);
    }
    if (params.home_vault) args.push("--home-vault", String(params.home_vault));
    return parseCliOutput(await runCli(args, { extraEnv: vaultEnv() }));
  }
  if (name === "aperture_vault_list") {
    const reg = safeMcpPath(params.registry, "registry", { requireWorkspace: true });
    args.push("vault", "list", "--registry", reg, "--json");
    if (params.kind) args.push("--kind", String(params.kind));
    if (params.status) args.push("--status", String(params.status));
    for (const s of params.allowed_scopes ?? []) args.push("--allowed-scope", String(s));
    if (params.trust) args.push("--trust", String(params.trust));
    return parseCliOutput(await runCli(args, { extraEnv: vaultEnv() }));
  }
  if (name === "aperture_vault_propose") {
    const reg = safeMcpPath(params.registry, "registry", { requireWorkspace: true });
    args.push("vault", "propose", "--registry", reg, "--from", String(params.from), "--json");
    for (const d of params.dims ?? []) args.push("--dim", String(d));
    if (params.kind) args.push("--kind", String(params.kind));
    if (params.reason) args.push("--reason", String(params.reason));
    if (Number.isInteger(params.epoch)) args.push("--epoch", String(params.epoch));
    if (Number.isInteger(params.max_hops)) args.push("--max-hops", String(params.max_hops));
    for (const s of params.allowed_scopes ?? []) args.push("--allowed-scope", String(s));
    if (params.trust) args.push("--trust", String(params.trust));
    for (const r of params.revoked_vaults ?? []) args.push("--revoked-vault", String(r));
    return parseCliOutput(await runCli(args, { extraEnv: vaultEnv() }));
  }
  if (name === "aperture_vault_validate") {
    const reg = safeMcpPath(params.registry, "registry", { requireWorkspace: true });
    args.push("vault", "validate", "--registry", reg, "--proposal", "-", "--json");
    if (params.from) args.push("--from", String(params.from));
    if (Number.isInteger(params.epoch)) args.push("--epoch", String(params.epoch));
    if (Number.isInteger(params.max_hops)) args.push("--max-hops", String(params.max_hops));
    for (const s of params.allowed_scopes ?? []) args.push("--allowed-scope", String(s));
    if (params.trust) args.push("--trust", String(params.trust));
    for (const r of params.revoked_vaults ?? []) args.push("--revoked-vault", String(r));
    for (const r of params.revoked_routes ?? []) args.push("--revoked-route", String(r));
    return parseCliOutput(await runCli(args, { input: JSON.stringify(params.proposal), extraEnv: vaultEnv() }));
  }
  if (name === "aperture_vault_assemble") {
    const reg = safeMcpPath(params.registry, "registry", { requireWorkspace: true });
    args.push("vault", "assemble", "--registry", reg, "--from", String(params.from), "--json");
    if (params.query) args.push("--query", String(params.query));
    if (Number.isInteger(params.epoch)) args.push("--epoch", String(params.epoch));
    for (const s of params.allowed_scopes ?? []) args.push("--allowed-scope", String(s));
    if (params.trust) args.push("--trust", String(params.trust));
    for (const r of params.revoked_vaults ?? []) args.push("--revoked-vault", String(r));
    if (Number.isInteger(params.budget_tokens)) args.push("--budget-tokens", String(params.budget_tokens));
    if (Number.isInteger(params.max_packets)) args.push("--max-packets", String(params.max_packets));
    let input = null;
    if (params.proposal) {
      args.push("--proposal", "-");
      input = JSON.stringify(params.proposal);
    }
    return parseCliOutput(await runCli(args, { input, extraEnv: vaultEnv() }));
  }
  throw new Error(`unknown tool: ${name}`);
}

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function contentLengthFrame(buffer) {
  const crlf = buffer.indexOf(Buffer.from("\r\n\r\n"));
  const lf = buffer.indexOf(Buffer.from("\n\n"));
  const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
  if (end < 0) return buffer.toString("utf8").startsWith("Content-Length:") ? "pending" : null;
  const delimiter = crlf >= 0 && (lf < 0 || crlf < lf) ? 4 : 2;
  const headerText = buffer.subarray(0, end).toString("utf8");
  const match = headerText.match(/(?:^|\r?\n)Content-Length:\s*(\d+)/i);
  if (!match) return null;
  return { length: Number(match[1]), headerBytes: end + delimiter };
}

async function handle(message) {
  const id = message.id;
  try {
    if (message.jsonrpc !== "2.0") throw Object.assign(new Error("jsonrpc must be 2.0"), { code: -32600 });
    if (message.method === "notifications/initialized") return;
    if (message.method === "ping") {
      if (id !== undefined) writeMessage(response(id, {}));
      return;
    }
    if (message.method === "initialize") {
      writeMessage(
        response(id, {
          protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "aperture-context-runtime", version: "0.6.0" },
        }),
      );
      return;
    }
    if (message.method === "tools/list") {
      writeMessage(response(id, { tools: TOOLS }));
      return;
    }
    if (message.method === "tools/call") {
      const name = message.params?.name;
      if (!TOOLS.some((tool) => tool.name === name)) {
        throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32602 });
      }
      const result = await callTool(name, message.params?.arguments ?? {});
      const toolResult = { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      writeMessage(response(id, toolResult));
      return;
    }
    throw Object.assign(new Error(`method not found: ${message.method}`), { code: -32601 });
  } catch (error) {
    writeMessage(jsonRpcError(id, error.code ?? -32000, sanitizeMcpError(error)));
  }
}

let buffer = Buffer.alloc(0);
let expectedLength = null;
let dispatch = Promise.resolve();

function enqueue(message) {
  dispatch = dispatch.then(() => handle(message)).catch((error) => {
    writeMessage(jsonRpcError(message?.id ?? null, -32000, sanitizeMcpError(error)));
  });
}

function consume() {
  while (buffer.length) {
    if (expectedLength !== null) {
      if (buffer.length < expectedLength) return;
      const body = buffer.subarray(0, expectedLength).toString("utf8");
      buffer = buffer.subarray(expectedLength);
      expectedLength = null;
      try {
        enqueue(JSON.parse(body));
      } catch {
        writeMessage(jsonRpcError(null, -32700, "parse error"));
      }
      continue;
    }
    const frame = contentLengthFrame(buffer);
    if (frame === "pending") return;
    if (frame) {
      expectedLength = frame.length;
      buffer = buffer.subarray(frame.headerBytes);
      continue;
    }
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) return;
    const line = buffer.subarray(0, newline).toString("utf8").trim();
    buffer = buffer.subarray(newline + 1);
    if (!line) continue;
    try {
      enqueue(JSON.parse(line));
    } catch {
      writeMessage(jsonRpcError(null, -32700, "parse error"));
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  consume();
});

