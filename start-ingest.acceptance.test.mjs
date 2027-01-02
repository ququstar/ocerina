import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { sha256 } from './contracts.mjs';
import { ingestJsonl } from './ingest-hook.mjs';
import { recordSeenHashes, loadSeenHashes, validateCommittedFrame } from './projector.mjs';

const root = path.dirname(new URL(import.meta.url).pathname).replace(/^\//, '').replaceAll('/', path.sep);
const hook = path.join(root, 'ingest-hook.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aperture-accept-'));
const business = path.join(temp, 'business');
const home = path.join(temp, 'home');
const env = { ...process.env, APERTURE_HOME: home };
const cli = path.join(root, 'bin', 'aperture.mjs');
let companion = null;

after(() => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});

test('ingestJsonl normalization, BOM, malformed input and CLI hook', () => {
// SessionStart, PreCompact, BOM, malformed input, unknown envelope and four-state tool calls.
const rows = ingestJsonl(
  '\uFEFF{"hook":"SessionStart","session_id":"s","prompt":"<|user|> hi <|end|>",'
  + '"toolCalls":[{"status":"returned"},{"status":"failed"},{"status":"wat"}]}\n'
  + '{"hook":"PreCompact","session_id":"s","prompt":"bye"}\n'
  + '{"hook":"mystery","prompt":"x"}\nnot-json',
);
assert.equal(rows[0].normalized, 'hi');
assert.equal(rows[0].toolCalls.attempted, 3);
assert.equal(rows[0].toolCalls.returned, 1);
assert.equal(rows[0].toolCalls.failed, 1);
assert.equal(rows[0].toolCalls.unknown, 1);
assert.equal(rows[0].raw_hash.length, 64);
assert.equal(rows[0].normalized_hash.length, 64);
assert.equal(rows[0].segment_id, 's:1');
assert.equal(rows[2].envelope, 'mystery');
assert.equal(rows[3].status, 'failed');
assert.equal(ingestJsonl('{"no_net_savings":true,"session_id":"s"}')[0].reason, 'no-net-savings');
assert.equal(
  ingestJsonl('{"hook":"PreCompact","original":"x","summary_text":"summary"}')[0].normalized,
  'summary',
);

const output = execFileSync(process.execPath, [hook], { windowsHide: true,
  input: '{"hook":"SessionStart","session_id":"cli","prompt":"ok"}\n',
  encoding: 'utf8',
});
assert.equal(JSON.parse(output).session_id, 'cli');
});

test('BOM-bearing PreCompact CLI ingest, start/open/query, privacy and companion git consistency', () => {
// Persist a BOM-bearing PreCompact record through the real CLI and open both refs.
fs.mkdirSync(business);
execFileSync('git', ['init', '--quiet'], { windowsHide: true, cwd: business });
const payload = Buffer.from('\uFEFF{"hook":"PreCompact","session_id":"redteam-session","prompt":"hello"}\n');
const ingestOutput = execFileSync(process.execPath, [cli, 'ingest-hook'], { windowsHide: true,
  cwd: business,
  env,
  input: payload,
  encoding: 'utf8',
});
const ingested = JSON.parse(ingestOutput);
const rawJson = '{"hook":"PreCompact","session_id":"redteam-session","prompt":"hello"}';
const expectedRawHash = crypto.createHash('sha256')
  .update(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(rawJson)]))
  .digest('hex');
assert.equal(ingested.raw_hash, expectedRawHash);
assert.equal(ingested.raw_bytes_length, Buffer.byteLength(rawJson) + 3);
assert.notEqual(ingested.raw_hash, crypto.createHash('sha256').update(rawJson).digest('hex'));
assert.notEqual(ingested.raw_hash, ingested.normalized_hash);
assert.equal(ingested.segment_id, 'redteam-session:1');
const startOutput = execFileSync(process.execPath, [cli, 'start'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
});
assert.match(startOutput, /aperture open redteam-session:1/);
const projectionRef = startOutput.match(/Ref (projection:[0-9a-f]+)/)?.[1];
assert.ok(projectionRef);
const openedProjection = execFileSync(process.execPath, [cli, 'open', projectionRef], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
});
assert.match(openedProjection, /\[DELTA \/ ALERT\]|\[ABSENCE\]|aperture: clean/);
const secondStart = execFileSync(process.execPath, [cli, 'start'], { windowsHide: true, cwd: business, env, encoding: 'utf8' });
assert.match(secondStart, /无变化 · Ref projection:[0-9a-f]+ · 门牌 1 条 \(ok=1, blocked=0\)/);
const otherSessionStart = execFileSync(
  process.execPath,
  [cli, 'start', '--session', 'peer-session'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
);
assert.match(otherSessionStart, /aperture open redteam-session:1/);
const queried = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'open', '--query', 'hello'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(queried.count, 1);
assert.equal(queried.segments[0].segment_id, 'redteam-session:1');
const privateMemoryDir = path.join(temp, 'peer', 'home', '.memory');
fs.mkdirSync(privateMemoryDir, { recursive: true });
assert.throws(
  () => execFileSync(process.execPath, [cli, 'start', '--business', privateMemoryDir], { windowsHide: true,
    cwd: business,
    env,
    stdio: 'pipe',
  }),
  /sensitive-private-target/,
);
const openedSegment = JSON.parse(execFileSync(process.execPath, [cli, 'open', ingested.segment_id], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(openedSegment.raw_hash, ingested.raw_hash);
const openedHash = JSON.parse(execFileSync(process.execPath, [cli, 'open', ingested.normalized_hash], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(openedHash.segment_id, ingested.segment_id);
// Second ingest-hook invocation for the same session increments segment_id instead of colliding at :1.
const secondIngest = JSON.parse(execFileSync(process.execPath, [cli, 'ingest-hook'], { windowsHide: true,
  cwd: business,
  env,
  input: '{"hook":"PreCompact","session_id":"redteam-session","prompt":"second turn"}\n',
  encoding: 'utf8',
}));
assert.equal(secondIngest.segment_id, 'redteam-session:2');
const openedSecond = JSON.parse(execFileSync(process.execPath, [cli, 'open', 'redteam-session:2'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(openedSecond.normalized, 'second turn');

const noSavings = execFileSync(process.execPath, [cli, 'ingest-hook'], { windowsHide: true,
  cwd: business,
  env,
  input: '{"hook":"PreCompact","original":"x","summary":"this is longer than x"}\n',
  encoding: 'utf8',
});
assert.equal(JSON.parse(noSavings).reason, 'no-net-savings');

const vaultRoot = path.join(home, 'vaults');
const vaultNames = fs.readdirSync(vaultRoot);
assert.equal(vaultNames.length, 1);
companion = path.join(vaultRoot, vaultNames[0]);
const gitLog = execFileSync('git', ['log', '-1', '--format=%H'], { windowsHide: true,
  cwd: companion,
  encoding: 'utf8',
}).trim();
assert.match(gitLog, /^[0-9a-f]{40}$/);
const gitStatus = execFileSync('git', ['status', '--short', '--untracked-files=all'], { windowsHide: true,
  cwd: companion,
  encoding: 'utf8',
}).trim();
assert.equal(gitStatus, '');
assert.match(fs.readFileSync(path.join(companion, '.gitignore'), 'utf8'), /start\.last/);
assert.match(fs.readFileSync(path.join(companion, '.gitignore'), 'utf8'), /ior\.seen\.json/);
const replay = JSON.parse(execFileSync(process.execPath, [cli, 'replay'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(replay.commit, gitLog);
assert.equal(replay.git_consistent, true);
assert.equal(replay.ledger_consistent, true);
const checkOut = JSON.parse(execFileSync(process.execPath, [cli, 'check'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(checkOut.vault_commit, gitLog);
assert.equal(checkOut.vault_git_consistent, true);
assert.equal(checkOut.business_git, 'available');
assert.equal(checkOut.liveness, 'degraded');
});

test('post-compact rehydrate, nudge cooldown, cold check and generic skill template', () => {
// Component-first fallback: --after-compact breaks quiet, rehydrates Start Page, and offers muteable nudge.
const rehydrated = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--after-compact', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(rehydrated.quiet, false);
assert.equal(rehydrated.rehydrated, true);
assert.equal(rehydrated.reason, 'post-compact-rehydrate');
assert.equal(rehydrated.liveness, 'degraded');
assert.equal(rehydrated.p0_mode, 'local-segments-fallback');
assert.match(rehydrated.text, /p0:echo_proposal/);
assert.equal(rehydrated.compile_manifest.after_compact, true);
assert.equal(rehydrated.nudges.length, 1);
assert.equal(rehydrated.nudges[0].id, 'post_compact_verify');
assert.equal(rehydrated.nudges[0].absence, 'source_reread_missing');
assert.equal(rehydrated.nudge_gate.reason, 'absence_detected');
assert.match(rehydrated.text, /\[NUDGE\]/);

// Immediate second post-compact start hits cross-process gate cooldown (anti-nagging).
const cooledDown = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--after-compact', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(cooledDown.nudges.length, 0);
assert.equal(cooledDown.nudge_gate.reason, 'cooldown');
assert.equal(cooledDown.nudge_gate.cooldown, true);
assert.match(cooledDown.text, /\[NUDGE suppressed: cooldown\]/);

// Cold check on uninitialized directory never reports 'no action required' when dead.
const brandNewDir = path.join(temp, 'brand-new-empty');
fs.mkdirSync(brandNewDir, { recursive: true });
const deadCheck = JSON.parse(execFileSync(process.execPath, [cli, 'check'], { windowsHide: true,
  cwd: brandNewDir,
  env,
  encoding: 'utf8',
}));
assert.equal(deadCheck.liveness, 'dead');
assert.notEqual(deadCheck.next_step, 'no action required');
assert.match(deadCheck.next_step, /aperture start/);

// Object-valued ingest record preview serializes cleanly without [object Object].
execFileSync(process.execPath, [cli, 'ingest-hook'], { windowsHide: true,
  cwd: business,
  env,
  input: '{"hook":"SessionStart","session_id":"obj-s","meta":{"k":1}}\n',
  encoding: 'utf8',
});
const objList = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'open', '--list', '--session', 'obj-s'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(objList.count, 1);
assert.doesNotMatch(objList.segments[0].preview, /\[object Object\]/);

// Generic component-first skill template ships placeholders and zero local private paths.
const skillMd = fs.readFileSync(path.join(root, 'skills', 'ocerina-hud', 'SKILL.md'), 'utf8');
const skillManifest = JSON.parse(
  fs.readFileSync(path.join(root, 'skills', 'ocerina-hud', 'manifest.json'), 'utf8'),
);
assert.equal(skillManifest.kind, 'skill');
assert.equal(skillManifest.aperture.requires_core, false);
assert.match(skillMd, /\{\{APERTURE_BIN\}\}/);
assert.match(skillMd, /\{\{SESSION_ID\}\}/);
assert.doesNotMatch(skillMd, /[A-Za-z]:[\\/]private[\\/]|<private-path>|private-home/i);
});

test('mute/unmute nudges, breath mode deep-call pop, pre-flags and non-git directory', () => {
// Agent can mute and unmute nudges, persisted cleanly in companion Git.
const mutedRun = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--after-compact', '--mute-nudge', 'post_compact_verify', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(mutedRun.nudges.length, 0);
assert.deepEqual(mutedRun.muted_nudges, ['post_compact_verify']);
const unmutedRun = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--after-compact', '--unmute-nudge', 'post_compact_verify', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(unmutedRun.nudges.length, 1);
assert.deepEqual(unmutedRun.muted_nudges, []);

// Breath mode defers L2 in flow, pops L2 on --deep-call.
const breathFlow = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--session', 'breath-s', '--mode', 'breath', '--force', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(breathFlow.compile_manifest.mode, 'breath');
assert.ok(breathFlow.deferred_l2.length >= 1);
assert.match(breathFlow.text, /deferred_l2=/);
const breathDeep = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'start', '--session', 'breath-s', '--mode', 'breath', '--deep-call', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(breathDeep.deferred_l2.length, 0);
assert.equal(breathDeep.compile_manifest.deep_call, true);
assert.equal(breathDeep.reason, 'deep-call-pop');

// Global flags before subcommand work identically.
const preFlagStart = JSON.parse(execFileSync(
  process.execPath,
  [cli, '--session', 'pre-flag', 'start', '--json'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(preFlagStart.operation, 'start');
assert.equal(preFlagStart.quiet, false);

// Non-git business directory distinguishes business_git from vault_git_consistent.
const nonGitDir = path.join(temp, 'plain-dir');
fs.mkdirSync(nonGitDir, { recursive: true });
execFileSync(process.execPath, [cli, 'start'], { windowsHide: true, cwd: nonGitDir, env, encoding: 'utf8' });
const nonGitCheck = JSON.parse(execFileSync(process.execPath, [cli, 'check'], { windowsHide: true,
  cwd: nonGitDir,
  env,
  encoding: 'utf8',
}));
assert.equal(nonGitCheck.business_git, 'not-a-git-repo');
assert.equal(nonGitCheck.vault_git_consistent, true);
assert.equal(nonGitCheck.liveness, 'degraded');

const startJson = JSON.parse(execFileSync(process.execPath, [cli, 'start', '--json'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(startJson.degraded, true);
assert.equal(startJson.capability.degraded, true);
assert.ok(startJson.capability.missing_pipes.includes('p0'));
assert.equal(
  execFileSync('git', ['status', '--short'], { windowsHide: true, cwd: business, encoding: 'utf8' }).trim(),
  '',
);
});

test('atomic IOR seen bindings, dual-track frames interop and weak-semantic receipts', () => {
// Atomic IOR payload remains parseable and keeps bindings.
recordSeenHashes(temp, [{
  frame_hash: 'f'.repeat(64),
  content_hash: 'c'.repeat(64),
  scope: 'public',
  epoch: 2,
  session_id: 's',
}]);
const seen = JSON.parse(fs.readFileSync(path.join(temp, 'ior.seen.json'), 'utf8'));
assert.equal(seen.bindings[0].scope, 'public');
assert.deepEqual(loadSeenHashes(temp), ['c'.repeat(64)]);

// Committed frame-v0 validation: valid committed frame passes and blocked packets are rejected.
const v0Base = {
  schema_version: 'frame-v0',
  source_refs: ['ev:1'],
  packets: [{ id: 'h1', representation: 'hot', text: 'live fact', evidence_ref: 'ev:1' }],
  metadata: {},
  structured: true,
};
const v0Committed = { ...v0Base, status: 'committed', frame_hash: sha256(v0Base) };
assert.equal(validateCommittedFrame(v0Committed).frame_hash, v0Committed.frame_hash);
assert.throws(
  () => validateCommittedFrame({
    ...v0Committed,
    packets: [...v0Committed.packets, { id: 'bad', representation: 'hot', blocked: true }],
  }),
  /blocked-packet-present/,
);

// Weak-semantic receipts (delivered/muted/unmuted/opened) and companion Git consistency.
execFileSync(
  process.execPath,
  [cli, 'open', 'redteam-session:2', '--record-receipt', '--session', 'receipt-s'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
);
const finalCheck = JSON.parse(execFileSync(process.execPath, [cli, 'check'], { windowsHide: true,
  cwd: business,
  env,
  encoding: 'utf8',
}));
assert.equal(finalCheck.vault_git_consistent, true);
assert.ok(finalCheck.receipt_summary.delivered >= 1);
assert.ok(finalCheck.receipt_summary.muted >= 1);
assert.ok(finalCheck.receipt_summary.unmuted >= 1);
assert.ok(finalCheck.receipt_summary.opened >= 1);
});

test('Tier 1 host bridges and read-only uninstall --plan', () => {
// Tier 1 non-blocking host bridges work via env + stdin/stdout.
const preBridgeOut = JSON.parse(execFileSync(
  process.execPath,
  [path.join(root, 'hooks', 'precompact-bridge.mjs')],
  { windowsHide: true,
    cwd: business,
    env: { ...env, APERTURE_BUSINESS: business },
    input: '{"hook":"PreCompact","session_id":"bridge-s","prompt":"bridge payload"}\n',
    encoding: 'utf8',
  },
));
assert.equal(preBridgeOut.segment_id, 'bridge-s:1');
const startBridgeOut = execFileSync(
  process.execPath,
  [path.join(root, 'hooks', 'session-start-bridge.mjs')],
  { windowsHide: true,
    cwd: business,
    env: { ...env, APERTURE_BUSINESS: business, APERTURE_SESSION: 'bridge-s', APERTURE_HOOK_EVENT: 'PostCompact' },
    encoding: 'utf8',
  },
);
assert.match(startBridgeOut, /开始 \(压缩后重醒 · 重读坐标\)/);
assert.match(startBridgeOut, /bridge-s:1/);

// Read-only uninstall --plan lists companion files without touching disk.
const uninstallPlan = JSON.parse(execFileSync(
  process.execPath,
  [cli, 'uninstall', '--plan'],
  { windowsHide: true, cwd: business, env, encoding: 'utf8' },
));
assert.equal(uninstallPlan.read_only, true);
assert.equal(uninstallPlan.vault_exists, true);
assert.deepEqual(uninstallPlan.side_effects_performed, []);
assert.ok(uninstallPlan.vault_files.some((f) => f.name === 'receipts.jsonl'));
assert.equal(fs.existsSync(companion), true);
});
