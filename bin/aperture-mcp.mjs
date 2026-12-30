#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "aperture.mjs");
const TOOLS = [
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

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function runCli(args, { input = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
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

function appendBusiness(args, business) {
  if (typeof business === "string" && business) args.push("--business", path.resolve(business));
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
    if (params.target) args.push(String(params.target));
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
          serverInfo: { name: "aperture-context-runtime", version: "0.4.0-alpha.1" },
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
    writeMessage(jsonRpcError(id, error.code ?? -32000, error instanceof Error ? error.message : String(error)));
  }
}

let buffer = Buffer.alloc(0);
let expectedLength = null;
let dispatch = Promise.resolve();

function enqueue(message) {
  dispatch = dispatch.then(() => handle(message)).catch((error) => {
    writeMessage(jsonRpcError(message?.id ?? null, -32000, error instanceof Error ? error.message : String(error)));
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

