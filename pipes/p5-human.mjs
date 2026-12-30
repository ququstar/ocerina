// P5 pipe: human anchors — signed policy state, control ledger, explicit pins and whitelist collectors.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256 } from "../contracts.mjs";
import { isSensitiveTarget, loadControl, loadPolicy, pathInside } from "../m2-policy.mjs";
import { hashItem, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

const DEFAULT_MAX_DEPTH = 3;
const SKIP_DIR_NAMES = Object.freeze([".git", "node_modules"]);

function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

function toPosix(rel) {
  return rel.split(path.sep).join("/");
}

function walkCollectorFiles(dir, maxDepth) {
  const found = [];
  const stack = [[dir, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const rel = toPosix(path.relative(dir, abs));
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.includes(entry.name)) continue;
        if (depth + 1 < maxDepth) stack.push([abs, depth + 1]);
        continue;
      }
      if (entry.isFile()) found.push({ abs, rel });
    }
  }
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

function collectFiles(businessDir, collectors, items) {
  let degraded = false;
  const include = (collectors.include ?? []).map(globToRegExp);
  const exclude = (collectors.exclude ?? []).map(globToRegExp);
  for (const candidate of walkCollectorFiles(businessDir, DEFAULT_MAX_DEPTH)) {
    const sensitive = isSensitiveTarget(candidate.rel);
    const included = include.some((re) => re.test(candidate.rel));
    const excluded = exclude.some((re) => re.test(candidate.rel));
    if (!included || excluded) continue;
    if (sensitive || !pathInside(businessDir, candidate.abs)) {
      degraded = true;
      items.push(hashItem({ kind: "collector_file", path: candidate.rel, denied: "sensitive-or-escaping-path" }));
      continue;
    }
    const stat = fs.statSync(candidate.abs);
    items.push(
      hashItem({
        kind: "collector_file",
        source_uri: pathToFileURL(candidate.abs).href,
        path: candidate.rel,
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        ...(() => {
          const hashes = readBytesWithHashes(candidate.abs);
          return {
            sha256: hashes.normalized_hash,
            raw_hash: hashes.raw_hash,
            normalized_hash: hashes.normalized_hash,
          };
        })(),
        trust: "ring0_local",
      }),
    );
  }
  return degraded;
}

export function runP5Human(options = {}) {
  const items = [];
  let degraded = false;
  let policy = null;

  if (typeof options.policyFile === "string" && options.policyFile) {
    try {
      policy = options.policy ?? loadPolicy(options.policyFile);
    } catch (error) {
      degraded = true;
      items.push(hashItem({ kind: "policy_anchor", denied: "policy-unreadable", error: String(error.message) }));
    }
  }
  if (policy) {
    items.push(
      hashItem({
        kind: "policy_anchor",
        source_uri: pathToFileURL(path.resolve(options.policyFile)).href,
        policy_hash: policy.policy_hash,
        max_privilege: policy.max_privilege,
        pipes: [...policy.pipes],
        allow_endpoint_count: policy.allow_endpoints.length,
        trust: "ring0_local",
      }),
    );
  }

  if (policy && typeof options.companionDir === "string" && options.companionDir) {
    const store = path.resolve(options.companionDir);
    let control;
    try {
      control = loadControl(store);
    } catch (error) {
      degraded = true;
      control = null;
      items.push(hashItem({ kind: "control_state", denied: "control-unreadable", error: String(error.message) }));
    }
    if (control) {
      const last = control.lastApproval;
      items.push(
        hashItem({
          kind: "control_state",
          source_uri: pathToFileURL(store).href,
          epoch: control.epoch,
          last_approval: last
            ? { plan_hash: last.plan_hash, policy_hash: last.policy_hash, revoked: Boolean(last.revoked) }
            : null,
          revoked: [...control.revoked].sort(),
          trust: "ring0_local",
        }),
      );
    }
  }

  if (typeof options.pinsFile === "string" && options.pinsFile) {
    const resolved = path.resolve(options.pinsFile);
    if (isSensitiveTarget(resolved)) {
      degraded = true;
      items.push(hashItem({ kind: "human_pin", denied: "sensitive-target" }));
    } else {
      let parsed;
      try {
        parsed = JSON.parse(readBytesWithHashes(resolved).normalizedText);
      } catch (error) {
        degraded = true;
        items.push(hashItem({ kind: "human_pin", denied: "pins-unreadable", error: String(error.message) }));
      }
      const pins = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.pins) ? parsed.pins : null;
      if (pins === null && parsed !== undefined) {
        degraded = true;
        items.push(hashItem({ kind: "human_pin", denied: "pins-shape", error: "expected array or {pins:[...]}" }));
      }
      for (const pin of pins ?? []) {
        const isBare = typeof pin === "string";
        const text = isBare ? pin : String(pin?.text ?? pin?.content ?? "");
        items.push(
          hashItem({
            kind: "human_pin",
            source_uri: pathToFileURL(resolved).href,
            pin_id: isBare ? sha256(text).slice(0, 16) : String(pin?.id ?? sha256(text).slice(0, 16)),
            priority: !isBare && pin?.priority === "high" ? "high" : "normal",
            text: text.slice(0, 2000),
            text_sha256: sha256(text),
            trust: "ring0_local",
          }),
        );
      }
    }
  }

  if (policy?.collectors && typeof options.businessDir === "string" && options.businessDir) {
    const businessDir = path.resolve(options.businessDir);
    if (fs.existsSync(businessDir) && fs.statSync(businessDir).isDirectory()) {
      if (collectFiles(businessDir, policy.collectors, items)) degraded = true;
    } else {
      degraded = true;
      items.push(hashItem({ kind: "collector_file", denied: "business-dir-missing", path: businessDir }));
    }
  }

  const anchoredKinds = ["policy_anchor", "human_pin", "control_state"];
  const anchored = items.some((x) => anchoredKinds.includes(x.kind));
  const status = degraded ? "degraded" : anchored ? "ok" : "idle";
  return pipeEnvelope({
    pipe: "p5",
    items,
    status,
    degraded,
    scope: options.scope ?? "public",
    trust: "ring0_local",
    sourceUri: options.sourceUri ?? "pipe://p5/human",
    now: options.now,
    ttlMs: options.ttlMs,
  });
}

export function parseP5Argv(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--policy") options.policyFile = argv[++i];
    else if (flag === "--companion") options.companionDir = argv[++i];
    else if (flag === "--pins") options.pinsFile = argv[++i];
    else if (flag === "--business") options.businessDir = argv[++i];
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(runP5Human(parseP5Argv(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
