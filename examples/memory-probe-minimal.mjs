#!/usr/bin/env node
// Read-only local Markdown memory provider for `aperture probe`.
// Emits generic evidence pointers (file + line span + text); the kernel ingress
// auto-ledger fills content_hash, scope, epoch, trust, and expires_at.
import fs from "node:fs";
import path from "node:path";

const raw = fs.readFileSync(0, "utf8").trim();
const req = raw ? JSON.parse(raw) : {};
const business = path.resolve(req.business_dir ?? process.cwd());
const root = fs.existsSync(path.join(business, "memory"))
  ? path.join(business, "memory")
  : business;
const terms = String(req.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
const packets = [];

function scan(file) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    if (!terms.some((term) => lower.includes(term))) return;
    packets.push({
      kind: "evidence",
      source_uri: path.relative(business, file).replaceAll(path.sep, "/"),
      source_span: { line_start: index + 1, line_end: index + 1 },
      summary: line.trim().slice(0, 200),
    });
  });
}

function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(full);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) scan(full);
  }
}

if (terms.length && fs.existsSync(root)) visit(root);
const output = { packets, proposals: [], provenance: [{ source: "memory-probe-minimal" }], cost_ms: 0 };
process.stdout.write(`${JSON.stringify(output)}\n`);
