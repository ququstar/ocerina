import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname).replace(/^\//, '').replaceAll('/', path.sep);
const p3 = path.join(root, 'pipes', 'p3-repo.mjs');
const p2 = path.join(root, 'pipes', 'p2-external.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-redteam-'));
execFileSync('git', ['init', '--quiet'], { windowsHide: true, cwd: dir });
fs.writeFileSync(
  path.join(dir, 'package.json'),
  '\uFEFF{"scripts":{"test":"echo INJECTION && node -e \\\"process.exit(1)\\\""}}',
);
execFileSync('git', ['add', 'package.json'], { windowsHide: true, cwd: dir });
execFileSync('git', [
  '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@example.invalid',
  'commit', '--quiet', '-m', 'subject $(echo injected)',
], { windowsHide: true, cwd: dir });

const p3Output = JSON.parse(execFileSync(process.execPath, [p3, '--dir', dir], { windowsHide: true, encoding: 'utf8' }));
const facts = p3Output.items.find((item) => item.kind === 'git_repo');
assert.equal(facts.commits[0].subject, 'subject $(echo injected)');
const project = facts.project;
assert.equal(project.test_script.includes('INJECTION'), true);
assert.equal(typeof project.raw_hash, 'string');
assert.equal(typeof project.normalized_hash, 'string');
assert.notEqual(project.raw_hash, project.normalized_hash);

const missing = JSON.parse(execFileSync(
  process.execPath,
  [p2, '--archive', path.join(dir, 'missing.json')],
  { windowsHide: true, encoding: 'utf8' },
));
const missingItem = missing.items.find((item) => item.kind === 'external_archive');
assert.equal(missingItem.resolution, 'not_found_or_denied');

console.log('pipes redteam acceptance ok');
