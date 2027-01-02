#!/usr/bin/env node
// Thin FreeHand hook recipe. It records Ocerina state and never owns a workflow.
import fs from "node:fs";
import path from "node:path";
import { isPathNestedOrSame } from "../m1-5-companion.mjs";
import { loadControl } from "../m2-policy.mjs";
import { appendRuntimeReceipt, doorplateCommand, resolveDoorplate } from "../reality-layer.mjs";
import { watchDuration, watchStart, watchStatus, watchStop, watchTick } from "../watch.mjs";

const USAGE = "usage: freehand-adapter.mjs session-start|pre-bash|post-turn|stop " +
  "--business <dir> --companion <vault> [--session <id>]";

function parseArgs(argv) {
  const opts = { positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--business") opts.business = argv[++i];
    else if (arg === "--companion" || arg === "--companion-root") opts.companion = argv[++i];
    else if (arg === "--session") opts.session = argv[++i];
    else if (arg === "--ref") opts.ref = argv[++i];
    else if (arg === "--command") opts.command = argv[++i];
    else if (arg === "--ttl") opts.ttl = argv[++i];
    else if (arg === "--idle-ttl") opts.idleTtl = argv[++i];
    else if (arg === "--interval-ms") opts.intervalMs = Number(argv[++i]);
    else if (!arg.startsWith("-")) opts.positionals.push(arg);
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}

function resolvedOrReal(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function roots(opts) {
  const business = path.resolve(opts.business ?? process.cwd());
  if (!opts.companion) throw new Error(`${USAGE}\n--companion is required`);
  const companion = path.resolve(opts.companion);
  if (
    isPathNestedOrSame(business, companion) ||
    isPathNestedOrSame(resolvedOrReal(business), resolvedOrReal(companion))
  ) {
    throw new Error("companion and business directories must be disjoint");
  }
  return { business, companion };
}

function emit(value) {
  console.log(JSON.stringify(value, null, 2));
}

function wireRoots(payload) {
  const business = payload.cwd ?? process.cwd();
  const companion = process.env.APERTURE_COMPANION ??
    (process.env.FREEHAND_HOME ? path.join(process.env.FREEHAND_HOME, "ocerina-companion") : null);
  if (!companion) throw new Error(`${USAGE}\nwire mode requires APERTURE_COMPANION or FREEHAND_HOME`);
  return { business, companion };
}

async function wireEvent(payload) {
  const event = payload.event ?? "status_line";
  const opts = { ...payload, ...wireRoots(payload) };
  if (event === "on_session_start") return sessionStart(opts);
  if (event === "on_session_end") {
    const { business, companion } = roots(opts);
    return emit(await watchStop({ companion, business }));
  }
  if (event === "pre_bash") {
    const res = await preBash(opts);
    if (!res.allowed) {
      console.error(res.reason || "watch-lease-unavailable");
      process.exitCode = 1;
    }
    return false;
  }
  if (event === "post_bash") return emit({ event, observed: true, command: payload.command ?? null });
  if (event === "post_turn") return postTurn({ ...opts, ref: payload.ref });
  if (event === "status_line") {
    const { companion } = roots(opts);
    const status = watchStatus({ companion });
    console.log(`oc ${status.status}${status.liveness ? ` (${status.liveness})` : ""}`);
    return;
  }
  throw new Error(`unsupported FreeHand event: ${event ?? "missing"}`);
}

async function sessionStart(opts) {
  const { business, companion } = roots(opts);
  const ttl = opts.ttl ?? "30m";
  watchDuration(ttl, "--ttl");
  let lease = watchStatus({ companion });
  if (lease.status !== "active" || ["stale", "expired"].includes(lease.liveness)) {
    lease = await watchStart({
      business,
      companion,
      session: opts.session ?? "freehand",
      ttl,
      idleTtl: opts.idleTtl ?? "10m",
      intervalMs: opts.intervalMs ?? 1000,
      ignoreBusinessPolicy: true,
    });
  }
  const receipt = appendRuntimeReceipt(companion, {
    event: "freehand_session_start",
    state: lease.status === "active" ? "alive" : lease.status,
    status: lease.status,
    liveness: lease.liveness,
    lease_id: lease.lease_id ?? null,
    session_id: opts.session ?? "freehand",
    tick: lease.ticks ?? 0,
    reason: "on_session_start",
  });
  emit({ operation: "freehand-session-start", hook: "on_session_start", lease, receipt });
}

async function preBash(opts) {
  const { business, companion } = roots(opts);
  const current = watchStatus({ companion });
  if (current.status !== "active" || ["stale", "expired"].includes(current.liveness)) {
    const receipt = appendRuntimeReceipt(companion, {
      event: "freehand_pre_bash",
      state: "rejected",
      status: current.status,
      liveness: current.liveness,
      lease_id: current.lease_id,
      session_id: opts.session ?? "freehand",
      reason: "watch-lease-unavailable",
      meta: { command_present: Boolean(opts.command) },
    });
    emit({ operation: "freehand-pre-bash", hook: "pre_bash", allowed: false,
      reason: "watch-lease-unavailable", receipt });
    return { allowed: false, reason: "watch-lease-unavailable" };
  }
  try {
    const tick = await watchTick({ business, companion, ignoreBusinessPolicy: true });
    const allowed = tick.active === true;
    const receipt = appendRuntimeReceipt(companion, {
      event: "freehand_pre_bash",
      state: allowed ? "allowed" : "rejected",
      status: tick.status,
      liveness: watchStatus({ companion }).liveness,
      lease_id: current.lease_id,
      session_id: opts.session ?? "freehand",
      tick: tick.ticks,
      reason: allowed ? "oc-hard-gate" : tick.reason ?? "watch-inactive",
      meta: { command_present: Boolean(opts.command) },
    });
    const reason = allowed ? "oc-hard-gate" : tick.reason ?? "watch-inactive";
    emit({ operation: "freehand-pre-bash", hook: "pre_bash", allowed,
      reason, receipt, tick });
    return { allowed, reason };
  } catch (error) {
    const receipt = appendRuntimeReceipt(companion, {
      event: "freehand_pre_bash",
      state: "rejected",
      status: "error",
      liveness: current.liveness,
      lease_id: current.lease_id,
      session_id: opts.session ?? "freehand",
      reason: error.message,
      meta: { command_present: Boolean(opts.command) },
    });
    emit({ operation: "freehand-pre-bash", hook: "pre_bash", allowed: false,
      reason: error.message, receipt });
    return { allowed: false, reason: error.message };
  }
}

function postTurn(opts) {
  const { companion } = roots(opts);
  const ref = opts.ref;
  if (!ref) {
    emit({ operation: "freehand-post-turn", hook: "post_turn", line: null, reason: "ref-required" });
    return;
  }
  const control = loadControl(companion);
  const doorplate = resolveDoorplate(companion, ref, { revoked: control.revoked });
  if (!doorplate) {
    emit({ operation: "freehand-post-turn", hook: "post_turn", line: null,
      status: "not_found", reason: "doorplate-not-found", ref });
    return;
  }
  const line = doorplate.status === "active" ? doorplateCommand(ref, "oc") : null;
  const receipt = appendRuntimeReceipt(companion, {
    event: "freehand_post_turn",
    state: doorplate.status,
    status: doorplate.status,
    liveness: "observed",
    session_id: opts.session ?? "freehand",
    reason: line ? "doorplate" : `doorplate-${doorplate.status}`,
    meta: { ref },
  });
  emit({ operation: "freehand-post-turn", hook: "post_turn", line, doorplate, receipt });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const hook = opts.positionals.shift();
  if (!hook && !process.stdin.isTTY) {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) throw new Error(USAGE);
    return wireEvent(JSON.parse(raw));
  }
  if (hook === "session-start") return sessionStart(opts);
  if (hook === "pre-bash") {
    const res = await preBash(opts);
    if (!res.allowed) {
      console.error(res.reason || "watch-lease-unavailable");
      process.exitCode = 1;
    }
    return;
  }
  if (hook === "post-turn") return postTurn(opts);
  if (hook === "stop") {
    const { companion, business } = roots(opts);
    return emit(await watchStop({ companion, business }));
  }
  throw new Error(USAGE);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
