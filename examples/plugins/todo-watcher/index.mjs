#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const input = fs.readFileSync(0, "utf8").trim();
const request = input ? JSON.parse(input) : {};
const root = path.resolve(request.business_dir ?? process.cwd());
const skip = new Set([".git", "node_modules", ".ssh", ".gnupg", ".aws", ".secrets", "secrets", "credentials"]);
const packets = [];

function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(/\b(TODO|FIXME)\b(?::?\s*(.*))?/i);
      if (!match) return;
      packets.push({
        kind: "todo",
        marker: match[1].toUpperCase(),
        summary: (match[2] ?? "").trim().slice(0, 240),
        file: path.relative(root, full).replaceAll("\\", "/"),
        line: index + 1,
      });
    });
  }
}

walk(root);
process.stdout.write(
  `${JSON.stringify({
    packets,
    proposals: [],
    provenance: [{ source: "todo-watcher", read_only: true }],
    cost_ms: 0,
  })}\n`,
);
