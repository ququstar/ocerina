import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256 } from './contracts.mjs';
import { createCheckpoint0, readDecisionReceipts } from './decision-node.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const ocCli = path.join(root, 'bin', 'oc.mjs');
const ZERO_HASH = '0'.repeat(64);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function spawnOc(args, { input = '', cwd = root, env = process.env, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(process.execPath, [ocCli, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: -1, signal: null, stdout, stderr: `${stderr}${err.message}`, timedOut, durationMs: Date.now() - start });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr, timedOut, durationMs: Date.now() - start });
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function initGitRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@local']);
  git(dir, ['config', 'user.name', 'Test']);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows temp dirs.
  }
}

test('Race 1: 12-way concurrent Decision-Node decide/escalate ledger race', async () => {
  const companion = makeTempDir('ocerina-race-decision-');
  const fixturesDir = makeTempDir('ocerina-race-decision-fx-');
  try {
    const budget = { ms_left: 1000, tokens_left: 1000, retries_left: 3 };
    const capabilities = {
      editable_context: true,
      kv_branch: true,
      lora_hotswap: true,
      strict_json: true,
    };

    // Create 12 distinct checkpoints in the SAME companion dir so all 12 workers
    // contend concurrently on decision-receipts.lock & decision-receipts.jsonl.
    const checkpoints = [];
    for (let i = 0; i < 12; i += 1) {
      const cp = createCheckpoint0({
        session_id: `race-s-${i}`,
        task_id: `race-t-${i}`,
        checkpoint_id: `checkpoint-race-${String(i).padStart(2, '0')}`,
        context_root_hash: sha256({ race: 'decision', i }),
        budget,
        capabilities,
        companion,
      });
      checkpoints.push(cp);
    }

    const tasks = checkpoints.map((cp, i) => {
      if (i % 2 === 0) {
        const cpFile = path.join(fixturesDir, `cp-${i}.json`);
        const propFile = path.join(fixturesDir, `prop-${i}.json`);
        const proposal = {
          kind: 'mode.select',
          decision_id: `decision-race-${String(i).padStart(2, '0')}`,
          checkpoint_id: cp.checkpoint_id,
          mode: i % 4 === 0 ? 'guarded' : 'minimal',
          context_root_hash: cp.context_root_hash,
        };
        fs.writeFileSync(cpFile, JSON.stringify(cp), 'utf8');
        fs.writeFileSync(propFile, JSON.stringify(proposal), 'utf8');
        return {
          kind: 'decide',
          index: i,
          checkpoint_id: cp.checkpoint_id,
          promise: spawnOc([
            'decide',
            '--checkpoint', cpFile,
            '--proposal', propFile,
            '--companion', companion,
            '--json',
          ]),
        };
      }
      return {
        kind: 'escalate',
        index: i,
        checkpoint_id: cp.checkpoint_id,
        promise: spawnOc([
          'escalate',
          '--checkpoint', cp.checkpoint_id,
          '--reason', `RACE_ESCALATE_${i}`,
          '--companion', companion,
          '--json',
        ]),
      };
    });

    const results = await Promise.all(tasks.map((t) => t.promise));

    // Zero LEDGER_CORRUPT and all 12 concurrent workers succeeded.
    for (let i = 0; i < results.length; i += 1) {
      const res = results[i];
      const task = tasks[i];
      assert.equal(res.timedOut, false, `worker ${i} (${task.kind}) timed out`);
      assert.equal(
        /LEDGER_CORRUPT/.test(res.stderr),
        false,
        `worker ${i} (${task.kind}) hit LEDGER_CORRUPT: ${res.stderr}`,
      );
      assert.equal(res.status, 0, `worker ${i} (${task.kind}) exited ${res.status}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true, `worker ${i} (${task.kind}) returned ok!=true: ${res.stdout}`);
    }

    // Validate entire SHA-256 prev_receipt_hash chain via readDecisionReceipts + explicit checks.
    const receipts = readDecisionReceipts(companion);
    assert.equal(receipts.length, 24, `expected 12 checkpoint.created + 6 mode.selected + 6 escalated, got ${receipts.length}`);

    let previous = ZERO_HASH;
    const seenReceiptIds = new Set();
    const eventCounts = { 'checkpoint.created': 0, 'mode.selected': 0, escalated: 0 };
    const actedCheckpoints = new Set();

    for (let idx = 0; idx < receipts.length; idx += 1) {
      const record = receipts[idx];
      assert.equal(seenReceiptIds.has(record.receipt_id), false, `duplicate receipt_id at index ${idx}`);
      seenReceiptIds.add(record.receipt_id);

      const { receipt_hash, ...body } = record;
      assert.equal(record.prev_receipt_hash, previous, `chain fork/gap at index ${idx} (${record.event})`);
      assert.equal(receipt_hash, sha256(body), `hash mismatch at index ${idx} (${record.event})`);
      previous = receipt_hash;

      assert.ok(record.event in eventCounts, `unexpected event ${record.event}`);
      eventCounts[record.event] += 1;
      if (record.event === 'mode.selected' || record.event === 'escalated') {
        assert.equal(
          actedCheckpoints.has(record.checkpoint_id),
          false,
          `duplicate action for checkpoint ${record.checkpoint_id}`,
        );
        actedCheckpoints.add(record.checkpoint_id);
      }
    }

    assert.deepEqual(eventCounts, { 'checkpoint.created': 12, 'mode.selected': 6, escalated: 6 });
    assert.equal(actedCheckpoints.size, 12);

    // Verify zero leftover .lock files.
    const leftoverLocks = fs.readdirSync(companion).filter((name) => name.endsWith('.lock'));
    assert.deepEqual(leftoverLocks, [], `leftover lock files: ${leftoverLocks.join(', ')}`);
  } finally {
    cleanup(companion);
    cleanup(fixturesDir);
  }
});

test('Race 2: 12-way concurrent Multi-Repo Read-Only Discovery + Cross-Vault Assembly + Tombstone Race', async () => {
  const base = makeTempDir('ocerina-race-multirepo-');
  const reposDir = path.join(base, 'repos');
  const compsDir = path.join(base, 'comps');
  try {
    const homeRepo = path.join(reposDir, 'home');
    const projRepo = path.join(reposDir, 'project');
    const studyRepo = path.join(reposDir, 'study');

    const homeComp = path.join(compsDir, 'home');
    const projComp = path.join(compsDir, 'project');
    const studyComp = path.join(compsDir, 'study');

    initGitRepo(homeRepo, {
      'README.md': '# Home\nneedle_shared home anchor\n',
    });
    initGitRepo(projRepo, {
      'README.md': '# Project\nneedle_shared project note\n',
      'notes/item-0.md': 'needle_shared item-0 content\n',
      'notes/item-1.md': 'needle_shared item-1 content\n',
      'notes/item-2.md': 'needle_shared item-2 content\n',
      'notes/item-3.md': 'needle_shared item-3 content\n',
    });
    initGitRepo(studyRepo, {
      'README.md': '# Study\nneedle_shared study finding\n',
    });

    // Initialize real companion vaults via CLI.
    for (const [label, repo, comp] of [
      ['home', homeRepo, homeComp],
      ['project', projRepo, projComp],
      ['study', studyRepo, studyComp],
    ]) {
      const initRes = await spawnOc(['init', '--business', repo, '--companion', comp]);
      assert.equal(initRes.status, 0, `oc init failed for ${label}: ${initRes.stderr}`);
    }

    const specFile = path.join(base, 'topology.json');
    fs.writeFileSync(specFile, JSON.stringify({
      vaults: [
        {
          vault_id: 'home',
          root: homeRepo,
          companion: homeComp,
          kind: 'home',
          dimensions: { profile: 'colorina' },
          scope: 'scope:ocerina:home',
          trust: 'ring0_local',
        },
        {
          vault_id: 'project',
          root: projRepo,
          companion: projComp,
          kind: 'project',
          dimensions: { profile: 'colorina', project: 'ocerina' },
          scope: 'scope:ocerina:project',
          trust: 'ring1_workspace',
          parent_vault_id: 'home',
        },
        {
          vault_id: 'study',
          root: studyRepo,
          companion: studyComp,
          kind: 'task',
          dimensions: { profile: 'colorina', project: 'ocerina', scene: 'study' },
          scope: 'scope:ocerina:study',
          trust: 'ring1_workspace',
          parent_vault_id: 'project',
        },
      ],
    }, null, 2), 'utf8');

    const indexPaths = {
      home: path.join(homeRepo, '.git', 'index'),
      project: path.join(projRepo, '.git', 'index'),
      study: path.join(studyRepo, '.git', 'index'),
    };
    const indexMtimeBefore = Object.fromEntries(
      Object.entries(indexPaths).map(([k, p]) => [k, fs.statSync(p).mtimeMs]),
    );
    const indexHashBefore = Object.fromEntries(
      Object.entries(indexPaths).map(([k, p]) => [k, sha256(fs.readFileSync(p))]),
    );

    // 4 discover workers
    const discoverTasks = Array.from({ length: 4 }, (_, i) => ({
      kind: 'discover',
      i,
      promise: spawnOc(['vault', 'discover', '--spec', specFile, '--json']),
    }));

    // 4 chained propose | assemble workers
    const chainTasks = Array.from({ length: 4 }, (_, i) => ({
      kind: 'propose-assemble',
      i,
      promise: (async () => {
        const proposeRes = await spawnOc([
          'vault', 'propose', '--spec', specFile, '--from', 'home',
          '--dim', 'project=ocerina', '--dim', 'scene=study', '--kind', 'task', '--json',
        ]);
        if (proposeRes.status !== 0) {
          return { proposeRes, assembleRes: null };
        }
        const assembleRes = await spawnOc([
          'vault', 'assemble', '--spec', specFile, '--proposal', '-', '--from', 'home',
          '--query', 'needle_shared', '--allowed-scope', 'scope:ocerina:*',
          '--trust', 'ring1_workspace', '--budget-tokens', '600', '--json',
        ], { input: proposeRes.stdout });
        return { proposeRes, assembleRes };
      })(),
    }));

    // 4 concurrent pin workers (--keep / --forget) against project companion
    const pinTasks = Array.from({ length: 4 }, (_, i) => {
      const actionFlag = i % 2 === 0 ? '--keep' : '--forget';
      return {
        kind: 'pin',
        i,
        ref: `notes/item-${i}.md`,
        action: actionFlag.slice(2),
        promise: spawnOc([
          'p', `notes/item-${i}.md`, actionFlag,
          '--business', projRepo, '--companion', projComp, '--json',
        ]),
      };
    });

    const [discoverResults, chainResults, pinResults] = await Promise.all([
      Promise.all(discoverTasks.map((t) => t.promise)),
      Promise.all(chainTasks.map((t) => t.promise)),
      Promise.all(pinTasks.map((t) => t.promise)),
    ]);

    // Verify all 4 discover calls exit 0, read-only, active_vault_switched: false, deterministic hash.
    const discoverHashes = [];
    for (let i = 0; i < discoverResults.length; i += 1) {
      const res = discoverResults[i];
      assert.equal(res.timedOut, false, `discover[${i}] timed out`);
      assert.equal(res.status, 0, `discover[${i}] exited ${res.status}: ${res.stderr}`);
      const out = JSON.parse(res.stdout);
      assert.equal(out.operation, 'vault-discover');
      assert.equal(out.active_vault_switched, false);
      assert.equal(out.read_only, true);
      assert.deepEqual(out.side_effects_performed, []);
      discoverHashes.push(out.registry_hash);
    }
    assert.equal(
      new Set(discoverHashes).size,
      1,
      `non-deterministic registry_hash across discover calls: ${discoverHashes.join(', ')}`,
    );

    // Verify all 4 chained propose | assemble calls exit 0 with active_vault_switched: false.
    for (let i = 0; i < chainResults.length; i += 1) {
      const { proposeRes, assembleRes } = chainResults[i];
      assert.equal(proposeRes.timedOut, false, `propose[${i}] timed out`);
      assert.equal(proposeRes.status, 0, `propose[${i}] exited ${proposeRes.status}: ${proposeRes.stderr}`);
      const propOut = JSON.parse(proposeRes.stdout);
      assert.equal(propOut.active_vault_switched, false);
      assert.equal(propOut.read_only, true);

      assert.ok(assembleRes, `assemble[${i}] did not run`);
      assert.equal(assembleRes.timedOut, false, `assemble[${i}] timed out`);
      assert.equal(assembleRes.status, 0, `assemble[${i}] exited ${assembleRes.status}: ${assembleRes.stderr}`);
      const asmOut = JSON.parse(assembleRes.stdout);
      assert.equal(asmOut.operation, 'vault-assemble');
      assert.equal(asmOut.active_vault_switched, false);
      assert.equal(asmOut.read_only, true);
      assert.deepEqual(asmOut.side_effects_performed, []);
      assert.deepEqual(asmOut.scanned_vaults, ['home', 'project', 'study']);
    }

    // Verify all 4 pin workers succeeded and generic-pins.jsonl has zero parse errors.
    for (let i = 0; i < pinResults.length; i += 1) {
      const res = pinResults[i];
      assert.equal(res.timedOut, false, `pin[${i}] timed out`);
      assert.equal(res.status, 0, `pin[${i}] exited ${res.status}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.packet.status, 'recorded');
    }

    const pinsFile = path.join(projComp, 'generic-pins.jsonl');
    assert.equal(fs.existsSync(pinsFile), true, 'generic-pins.jsonl must exist');
    const pinLines = fs.readFileSync(pinsFile, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.equal(pinLines.length, 4, `expected 4 lines in generic-pins.jsonl, got ${pinLines.length}`);
    const parsedPins = pinLines.map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`generic-pins.jsonl parse error at line ${idx + 1}: ${err.message} | raw=${line}`);
      }
    });
    const recordedRefs = parsedPins.map((p) => `${p.ref}:${p.action}`).sort();
    assert.deepEqual(recordedRefs, [
      'notes/item-0.md:keep',
      'notes/item-1.md:forget',
      'notes/item-2.md:keep',
      'notes/item-3.md:forget',
    ]);

    // Verify ZERO .git/index mtime or byte mutations across all 3 git repos.
    for (const [k, p] of Object.entries(indexPaths)) {
      const mtimeAfter = fs.statSync(p).mtimeMs;
      const hashAfter = sha256(fs.readFileSync(p));
      assert.equal(mtimeAfter, indexMtimeBefore[k], `${k} .git/index mtime mutated (${indexMtimeBefore[k]} -> ${mtimeAfter})`);
      assert.equal(hashAfter, indexHashBefore[k], `${k} .git/index contents mutated`);
    }
  } finally {
    cleanup(base);
  }
});

test('Race 3: 8-way concurrent ingest-hook + start --json race', async () => {
  const base = makeTempDir('ocerina-race-ingest-');
  const business = path.join(base, 'business');
  const companion = path.join(base, 'companion');
  try {
    fs.mkdirSync(business, { recursive: true });
    initGitRepo(business, { 'README.md': '# Ingest Race Repo\n' });

    const initRes = await spawnOc(['init', '--business', business, '--companion', companion]);
    assert.equal(initRes.status, 0, `oc init failed: ${initRes.stderr}`);

    // 6 concurrent ingest-hook processes (with unique payloads so every line is identifiable)
    const ingestTasks = Array.from({ length: 6 }, (_, i) => {
      const payload = JSON.stringify({
        hook: 'SessionStart',
        session_id: `ingest-race-${i}`,
        prompt: `concurrent payload ${i} ${'x'.repeat(256)}`,
      }) + '\n';
      return {
        kind: 'ingest-hook',
        i,
        promise: spawnOc(['ingest-hook', '--business', business, '--companion', companion], { input: payload }),
      };
    });

    // 2 concurrent start --json processes targeting the SAME business & companion dirs
    const startTasks = Array.from({ length: 2 }, (_, i) => ({
      kind: 'start',
      i,
      promise: spawnOc([
        'start', '--business', business, '--companion', companion,
        '--session', `start-race-${i}`, '--json',
      ]),
    }));

    const [ingestResults, startResults] = await Promise.all([
      Promise.all(ingestTasks.map((t) => t.promise)),
      Promise.all(startTasks.map((t) => t.promise)),
    ]);

    // Every line in ingest-hook.jsonl MUST be valid parseable JSON (zero torn/interleaved lines).
    const ingestFile = path.join(companion, 'ingest-hook.jsonl');
    assert.equal(fs.existsSync(ingestFile), true, 'ingest-hook.jsonl must exist');
    const rawIngest = fs.readFileSync(ingestFile, 'utf8');
    const ingestLines = rawIngest.split(/\r?\n/).filter(Boolean);
    const parsedIngest = ingestLines.map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`ingest-hook.jsonl corrupt JSON at line ${idx + 1}: ${err.message} | raw=${line}`);
      }
    });
    assert.equal(
      parsedIngest.length,
      6,
      `expected 6 valid records in ingest-hook.jsonl, got ${parsedIngest.length}`,
    );
    const sessions = parsedIngest.map((r) => r.session_id).sort();
    assert.deepEqual(sessions, [
      'ingest-race-0',
      'ingest-race-1',
      'ingest-race-2',
      'ingest-race-3',
      'ingest-race-4',
      'ingest-race-5',
    ]);

    // Record exact child process outcomes for diagnostics if any git/index.lock contention surfaces.
    const ingestFailures = ingestResults
      .map((r, i) => ({ i, status: r.status, timedOut: r.timedOut, stdoutEmpty: !r.stdout.trim(), stderr: r.stderr.trim() }))
      .filter((x) => x.timedOut || x.status !== 0 || x.stdoutEmpty);
    const startFailures = startResults
      .map((r, i) => ({ i, status: r.status, timedOut: r.timedOut, stdoutEmpty: !r.stdout.trim(), stderr: r.stderr.trim() }))
      .filter((x) => x.timedOut || x.status !== 0 || x.stdoutEmpty);

    // Subsequent oc check must return valid JSON without crashing.
    const checkRes = await spawnOc(['check', '--business', business, '--companion', companion]);
    assert.equal(checkRes.timedOut, false, 'oc check timed out');
    assert.equal(checkRes.status, 0, `oc check exited ${checkRes.status}: ${checkRes.stderr}`);
    const checkOut = JSON.parse(checkRes.stdout);
    assert.equal(checkOut.operation, 'check');
    assert.equal(checkOut.p0_session.segments, 6);

    // Surface any concurrent git/index.lock failure or silently swallowed ingest-hook stdout drop.
    assert.deepEqual(
      ingestFailures,
      [],
      `concurrent ingest-hook failures (likely commitCompanion git index.lock contention): ${canonicalJson(ingestFailures)}`,
    );
    assert.deepEqual(
      startFailures,
      [],
      `concurrent start --json failures (likely commitCompanion git index.lock contention): ${canonicalJson(startFailures)}`,
    );
    for (let i = 0; i < startResults.length; i += 1) {
      const parsed = JSON.parse(startResults[i].stdout);
      assert.equal(parsed.operation, 'start');
    }
  } finally {
    cleanup(base);
  }
});
