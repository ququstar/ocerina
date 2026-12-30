// P3 pipe: read-only repository archaeology, directory truth and O(1) baseline drift detection.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256 } from "../contracts.mjs";
import { isSensitiveTarget, pathInside } from "../m2-policy.mjs";
import { hashItem, pipeEnvelope, readBytesWithHashes } from "./pipe-envelope.mjs";

export const P3_BASELINE_STATUSES = Object.freeze(["clean", "drifted", "provenance_only"]);
const KEY_FILE_NAMES = Object.freeze(["README.md", "package.json", "VERSION.md", "aperture.policy.json"]);
const DEFAULT_MAX_DEPTH = 2;
const GIT_TIMEOUT_MS = 10000;

function gitRead(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
}

function readProjectMeta(dir) {
  const pkgFile = path.join(dir, "package.json");
  if (!fs.existsSync(pkgFile) || !fs.statSync(pkgFile).isFile()) return null;
  try {
    const pkgBytes = readBytesWithHashes(pkgFile);
    const pkg = JSON.parse(pkgBytes.normalizedText);
    if (!pkg || typeof pkg !== "object") return null;
    const testScript = typeof pkg.scripts?.test === "string" ? pkg.scripts.test.slice(0, 80) : null;
    return {
      name: typeof pkg.name === "string" ? pkg.name.slice(0, 64) : null,
      version: typeof pkg.version === "string" ? pkg.version.slice(0, 32) : null,
      type: typeof pkg.type === "string" ? pkg.type.slice(0, 16) : null,
      test_script: testScript,
      test_script_quoted_data: testScript === null ? null : JSON.stringify(testScript),
      raw_hash: pkgBytes.raw_hash,
      normalized_hash: pkgBytes.normalized_hash,
    };
  } catch {
    return null;
  }
}

function collectGitFacts(dir) {
  const project = readProjectMeta(dir);
  let symbolic = null;
  try {
    symbolic = gitRead(["symbolic-ref", "--short", "HEAD"], dir).trim() || null;
  } catch {
    symbolic = null;
  }
  let head;
  try {
    head = gitRead(["rev-parse", "HEAD"], dir).trim();
  } catch (headError) {
    if (symbolic === null) return { ok: false, error: String(headError.message) };
    // `git init` with no commit yet: the branch ref exists but HEAD is unborn, a valid state, not a Git failure.
    try {
      const dirty = gitRead(["status", "--porcelain", "--untracked-files=no"], dir).trim().length > 0;
      const trackedFiles = gitRead(["ls-files"], dir)
        .split(/\r?\n/)
        .filter((line) => line !== "").length;
      return {
        ok: true,
        unborn_head: true,
        branch: symbolic,
        head: null,
        dirty,
        commits: [],
        tracked_files: trackedFiles,
        ...(project ? { project } : {}),
      };
    } catch (error) {
      return { ok: false, error: String(error.message) };
    }
  }
  try {
    const branch = symbolic ?? gitRead(["rev-parse", "--abbrev-ref", "HEAD"], dir).trim();
    const dirty = gitRead(["status", "--porcelain", "--untracked-files=no"], dir).trim().length > 0;
    const rawLog = gitRead(["log", "-5", "--pretty=format:%H%x1f%s%x00"], dir);
    const commits = rawLog
      .split("\x00")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => {
        const [hash = "", subject = ""] = line.split("\x1f");
        return {
          hash,
          subject,
        };
      });
    const trackedFiles = gitRead(["ls-files"], dir)
      .split(/\r?\n/)
      .filter((line) => line !== "").length;
    return {
      ok: true,
      branch,
      head,
      dirty,
      commits,
      tracked_files: trackedFiles,
      ...(project ? { project } : {}),
    };
  } catch (error) {
    return { ok: false, error: String(error.message) };
  }
}

function walkDirectory(dir, maxDepth) {
  let fileCount = 0;
  let truncated = false;
  let sensitiveSkipped = 0;
  let entryCount = 0;
  let rootFileCount = 0;
  let rootDirCount = 0;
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
      if (entry.name === ".git") continue;
      entryCount += 1;
      const candidate = path.join(current, entry.name);
      if (isSensitiveTarget(candidate)) {
        sensitiveSkipped += 1;
        continue;
      }
      if (depth === 0 && entry.isDirectory()) rootDirCount += 1;
      if (depth === 0 && entry.isFile()) rootFileCount += 1;
      if (entry.isDirectory() && depth + 1 < maxDepth) {
        stack.push([candidate, depth + 1]);
        continue;
      }
      if (entry.isFile()) fileCount += 1;
      if (entry.isDirectory() && depth + 1 >= maxDepth) truncated = true;
    }
  }
  return {
    fileCount,
    truncated,
    sensitiveSkipped,
    entryCount,
    rootFileCount,
    rootDirCount,
  };
}

function collectDirFacts(dir, maxDepth) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== ".git");
  const isEmpty = entries.length === 0;
  const { fileCount, truncated, sensitiveSkipped, entryCount, rootFileCount, rootDirCount } = walkDirectory(
    dir,
    maxDepth,
  );
  const keyFiles = [];
  for (const name of KEY_FILE_NAMES) {
    const candidate = path.join(dir, name);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
    const stat = fs.statSync(candidate);
    keyFiles.push({
      path: name,
      size: stat.size,
      mtime_ms: Math.round(stat.mtimeMs),
      ...(() => {
        const hashes = readBytesWithHashes(candidate);
        return {
          sha256: hashes.normalized_hash,
          raw_hash: hashes.raw_hash,
          normalized_hash: hashes.normalized_hash,
        };
      })(),
    });
  }
  return hashItem({
    kind: "dir_scan",
    source_uri: pathToFileURL(dir).href,
    file_count: fileCount,
    entry_count: entryCount,
    root_file_count: rootFileCount,
    root_dir_count: rootDirCount,
    has_entries: entryCount > 0,
    has_files: fileCount > 0,
    max_depth: maxDepth,
    depth_truncated: truncated,
    sensitive_skipped: sensitiveSkipped,
    key_files: keyFiles,
    empty_dir: isEmpty,
    empty_dir_not_abandoned: isEmpty,
  });
}

function compareBaseline(dir, baseline, items) {
  let degraded = false;
  const records = Array.isArray(baseline?.files) ? baseline.files : null;
  if (!records) throw new Error("baseline must be an object with a files array");
  for (const record of records) {
    const rel = String(record?.path ?? "");
    const item = { kind: "baseline_check", path: rel };
    const abs = path.resolve(dir, rel);
    if (!rel || isSensitiveTarget(rel) || !pathInside(dir, abs)) {
      item.denied = "sensitive-or-escaping-path";
      degraded = true;
    } else if (!fs.existsSync(abs)) {
      item.status = "provenance_only";
      item.baseline = { size: record.size ?? null, mtime_ms: record.mtime_ms ?? null, sha256: record.sha256 ?? null };
    } else if (!fs.statSync(abs).isFile()) {
      item.status = "drifted";
      item.note = "not-a-file";
    } else {
      const stat = fs.statSync(abs);
      const mtimeMs = Math.round(stat.mtimeMs);
      if (stat.size === record.size && mtimeMs === Math.round(record.mtime_ms)) {
        item.status = "clean";
      } else {
        const current = readBytesWithHashes(abs).normalized_hash;
        if (current === record.sha256) {
          item.status = "clean";
          item.note = "mtime-only-touch";
        } else {
          item.status = "drifted";
          item.current = { size: stat.size, mtime_ms: mtimeMs, sha256: current };
        }
      }
    }
    items.push(hashItem(item));
  }
  return degraded;
}

export function runP3Repo(options = {}) {
  const dir = path.resolve(options.dir ?? process.cwd());
  if (isSensitiveTarget(dir)) throw new Error("p3 refuses a sensitive-target directory");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`p3 directory not found: ${dir}`);
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const items = [];
  let degraded = false;

  const isGitRepo = fs.existsSync(path.join(dir, ".git"));
  let gitOk = false;
  let unbornHead = false;
  if (isGitRepo) {
    const facts = collectGitFacts(dir);
    gitOk = facts.ok;
    unbornHead = Boolean(facts.unborn_head);
    if (facts.ok) {
      items.push(hashItem({ kind: "git_repo", source_uri: pathToFileURL(dir).href, ...facts }));
    } else {
      degraded = true;
      items.push(hashItem({ kind: "git_repo", available: false, error: facts.error, fallback: "dir_scan" }));
    }
  }
  if (!gitOk || unbornHead) items.push(collectDirFacts(dir, maxDepth));

  let baseline = options.baseline;
  if (baseline === undefined && typeof options.baselineFile === "string" && options.baselineFile) {
    baseline = JSON.parse(readBytesWithHashes(path.resolve(options.baselineFile)).normalizedText);
  }
  if (baseline !== undefined && baseline !== null) {
    if (compareBaseline(dir, baseline, items)) degraded = true;
  }

  const status = degraded ? "degraded" : "ok";
  return pipeEnvelope({
    pipe: "p3",
    items,
    status,
    degraded,
    scope: options.scope ?? "public",
    trust: "ring1_workspace",
    sourceUri: options.sourceUri ?? pathToFileURL(dir).href,
    now: options.now,
    ttlMs: options.ttlMs,
  });
}

export function parseP3Argv(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--dir") options.dir = argv[++i];
    else if (flag === "--baseline") options.baselineFile = argv[++i];
    else if (flag === "--max-depth") options.maxDepth = Number.parseInt(argv[++i], 10);
    else if (flag === "--scope") options.scope = argv[++i];
    else if (flag === "--ttl-ms") options.ttlMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`unknown flag: ${flag}`);
  }
  if (!options.dir) throw new Error("p3 requires --dir <path>");
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(runP3Repo(parseP3Argv(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
