import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, 'bin', 'aperture.mjs');

const packageData = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const packageFiles = packageData.files;
assert.ok(Array.isArray(packageFiles));
assert.ok(packageFiles.every((entry) => !entry.endsWith('.test.mjs')));

function packageFilesCover(relativePath) {
  return packageFiles.some((entry) => {
    if (entry.endsWith('/')) return relativePath.startsWith(entry);
    if (entry.includes('*')) {
      const escaped = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
      return new RegExp(`^${escaped}$`).test(relativePath);
    }
    return entry === relativePath;
  });
}

function staticRelativeImports(file) {
  const source = fs.readFileSync(file, 'utf8');
  const specs = new Set();
  for (const pattern of [
    /\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g,
  ]) {
    for (const match of source.matchAll(pattern)) specs.add(match[1]);
  }
  return [...specs];
}

const importQueue = [
  'bin/aperture.mjs',
  'bin/aperture-mcp.mjs',
  'hooks/precompact-bridge.mjs',
  'hooks/session-start-bridge.mjs',
];
const visitedImports = new Set();
while (importQueue.length > 0) {
  const relativeSource = importQueue.pop();
  if (visitedImports.has(relativeSource)) continue;
  visitedImports.add(relativeSource);
  const sourceFile = path.join(root, relativeSource);
  assert.equal(fs.existsSync(sourceFile), true, `missing entrypoint ${relativeSource}`);
  for (const specifier of staticRelativeImports(sourceFile)) {
    const resolved = path.resolve(path.dirname(sourceFile), specifier);
    const relativeTarget = path.relative(root, resolved).replaceAll(path.sep, '/');
    assert.equal(relativeTarget.startsWith('../'), false, `import escapes package root: ${specifier}`);
    assert.equal(fs.existsSync(resolved), true, `missing relative import ${relativeTarget}`);
    assert.equal(
      packageFilesCover(relativeTarget),
      true,
      `package files whitelist misses ${relativeTarget} imported by ${relativeSource}`,
    );
    if (!visitedImports.has(relativeTarget)) importQueue.push(relativeTarget);
  }
}

const requiredRuntimeFiles = [
  'bin/aperture.mjs',
  'hooks/precompact-bridge.mjs',
  'hooks/session-start-bridge.mjs',
  'contracts.mjs',
  'gate.mjs',
  'ingest-hook.mjs',
  'm1-5-companion.mjs',
  'm1-isolation.mjs',
  'm2-policy.mjs',
  'projector.mjs',
  'pipes/pipe-envelope.mjs',
  'pipes/p0-session.mjs',
  'pipes/p1-env-tool.mjs',
  'pipes/p2-external.mjs',
  'pipes/p3-repo.mjs',
  'pipes/p4-peers.mjs',
  'pipes/p5-human.mjs',
  'plugins.mjs',
  'probe-adapters.mjs',
  'nav.mjs',
  'watch.mjs',
  'docs/rfcs/0002-watch-lease-autonomous-bookkeeping.md',
  'bin/aperture-mcp.mjs',
];
for (const relativePath of requiredRuntimeFiles) {
  assert.equal(packageFilesCover(relativePath), true, `runtime file is not packaged: ${relativePath}`);
}

function walkFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(fullPath));
    else files.push(fullPath);
  }
  return files;
}
for (const file of walkFiles(root)) {
  const relativePath = path.relative(root, file).replaceAll(path.sep, '/');
  if (packageFilesCover(relativePath)) {
    assert.equal(relativePath.endsWith('.test.mjs'), false, `test file would ship: ${relativePath}`);
  }
}

const packageVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const versionFile = fs.readFileSync(path.join(root, 'VERSION.md'), 'utf8').trim();
const cliVersion = execFileSync(process.execPath, [cli, '--version'], { windowsHide: true, encoding: 'utf8' }).trim();
assert.equal(packageVersion, '0.4.0-alpha.1');
assert.equal(versionFile, packageVersion);
assert.equal(cliVersion, packageVersion);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocerina-v01-release-'));
const business = path.join(temp, 'business');
fs.mkdirSync(path.join(business, 'src'), { recursive: true });
fs.mkdirSync(path.join(business, 'home', '.memory', 'identity'), { recursive: true });
fs.writeFileSync(path.join(business, 'src', 'entry.txt'), 'public\n', 'utf8');
fs.writeFileSync(path.join(business, 'home', '.memory', 'identity', 'diary.md'), 'PRIVATE-MARKER\n', 'utf8');

const p3 = JSON.parse(execFileSync(process.execPath, [
  path.join(root, 'pipes', 'p3-repo.mjs'), '--dir', business, '--max-depth', '4',
], { windowsHide: true, encoding: 'utf8' }));
const dirScan = p3.items.find((item) => item.kind === 'dir_scan');
assert.equal(dirScan.has_entries, true);
assert.equal(dirScan.has_files, true);
assert.equal(dirScan.empty_dir, false);
assert.ok(dirScan.sensitive_skipped >= 1);
assert.doesNotMatch(JSON.stringify(p3), /PRIVATE-MARKER/);

const translatorDir = path.join(root, 'skills', 'intent-translator');
const manifest = JSON.parse(fs.readFileSync(path.join(translatorDir, 'manifest.json'), 'utf8'));
const skill = fs.readFileSync(path.join(translatorDir, 'SKILL.md'), 'utf8');
assert.equal(manifest.kind, 'skill');
assert.equal(manifest.aperture.requires_core, false);
assert.equal(manifest.side_effect, 'none');
assert.match(skill, /\{\{PRODUCT_NAME\}\}/);
assert.match(skill, /hook\.proposal/);

// Claude Code style hook_event_name maps cleanly through precompact-bridge -> ingest-hook.
const ccHome = path.join(temp, 'cc-home');
const ccOut = JSON.parse(execFileSync(
  process.execPath,
  [path.join(root, 'hooks', 'precompact-bridge.mjs')],
  { windowsHide: true,
    cwd: business,
    env: { ...process.env, APERTURE_HOME: ccHome, APERTURE_BUSINESS: business },
    input: '{"hook_event_name":"PreCompact","session_id":"cc-s","prompt":"<|user|> hi <|end|>"}\n',
    encoding: 'utf8',
  },
));
assert.equal(ccOut.envelope, 'PreCompact');
assert.equal(ccOut.normalized, 'hi');
assert.equal(ccOut.segment_id, 'cc-s:1');

// Start JSON exposes the effective presentation parameters rather than silently dropping them.
const lensVault = path.join(temp, 'lens-vault');
const lensOut = JSON.parse(execFileSync(
  process.execPath,
  [
    cli,
    'start',
    '--json',
    '--lens',
    'cold',
    '--max-tokens',
    '64',
    '--session',
    'lens-s',
    '--business',
    business,
    '--companion',
    lensVault,
  ],
  { windowsHide: true, cwd: business, encoding: 'utf8' },
));
assert.equal(lensOut.compile_manifest.lens, 'cold');
assert.equal(lensOut.compile_manifest.max_tokens, 64);

// Release docs stay free of stale snapshot hashes, dead audit links, and old release wording.
for (const doc of ['README.md', 'README.zh-CN.md', 'STATUS.md']) {
  const text = fs.readFileSync(path.join(root, doc), 'utf8');
  assert.doesNotMatch(text, /fe3cbe4/);
  assert.doesNotMatch(text, /hygiene-audit\.md/);
  assert.doesNotMatch(text, /17\/17/);
}
