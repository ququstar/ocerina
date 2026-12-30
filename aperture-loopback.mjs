#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const VERSION = "aperture-runtime@0.3.0";
const KINDS = new Set(["tool", "hook", "skill", "adapter"]);
const TERMINAL = new Set(["disabled", "disable", "revoked", "revoke"]);
const now = () => new Date().toISOString();
const ensure = (f) => fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const id = (p) => `${p}_${crypto.randomUUID()}`;
function append(log, event) {
  ensure(log);
  const r = {
    event_id: id("evt"),
    created_at: now(),
    runtime_version: VERSION,
    actor: event.actor ?? "loopback",
    ...event,
  };
  fs.appendFileSync(log, JSON.stringify(r) + "\n");
  return r;
}
function events(log) {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((x, i) => {
      try {
        return JSON.parse(x);
      } catch (e) {
        throw Error(`invalid JSONL at line ${i + 1}: ${e.message}`);
      }
    });
}
function replay(log) {
  const es = events(log),
    components = new Map(),
    calls = [],
    proposals = [];
  for (const e of es) {
    if (e.type === "component.registered") {
      components.set(e.manifest.id, { ...e.manifest, state: e.manifest.enabled === false ? "disabled" : "enabled" });
    } else if (e.type === "component.lifecycle") {
      const c = components.get(e.component_id);
      if (c) {
        if (c.state === "revoked" && e.action === "enable") continue;
        c.state =
          e.action === "enable"
            ? "enabled"
            : e.action === "disable"
              ? "disabled"
              : e.action === "revoke"
                ? "revoked"
                : e.action;
      }
    } else if (e.type === "component.invocation" || e.type === "component.receipt") {
      if (e.type === "component.receipt") calls.push(e.receipt);
    } else if (e.type === "hook.proposal") proposals.push(e);
  }
  return {
    runtime_version: VERSION,
    events: es.length,
    components: Object.fromEntries([...components].map(([k, v]) => [k, v])),
    calls,
    proposals,
  };
}
function state(log) {
  return replay(log).components;
}
function manifest(raw) {
  const m = { ...raw };
  if (!m.id || !m.version || !KINDS.has(m.kind))
    throw Error("manifest requires id, version and kind tool|hook|skill|adapter");
  m.enabled = m.enabled !== false;
  m.lifecycle = m.lifecycle ?? "enabled";
  m.reads = m.reads ?? [];
  m.writes = m.writes ?? [];
  m.triggers = m.triggers ?? [];
  m.side_effect = m.side_effect ?? "none";
  m.scope = m.scope ?? "project";
  if (m.kind === "skill") {
    m.tools = m.tools ?? [];
    m.hooks = m.hooks ?? [];
  }
  return m;
}
function scopeAllowed(declared, actual) {
  return declared === "*" || declared === actual || declared === `scope:${actual}`;
}
function checkScope(m, scope) {
  if (!scopeAllowed(m.scope, scope) && !(m.reads ?? []).some((x) => scopeAllowed(x, scope)))
    throw Error(`scope mismatch for ${m.id}: ${scope}`);
}
function handler(component, input, invocation) {
  const h = component.handler;
  if (h === "echo") return { value: input?.value ?? input };
  if (h === "sum") return { sum: (input?.numbers ?? []).reduce((a, b) => a + b, 0) };
  if (h === "proposal") return { candidate: input?.candidate ?? input, proposal_only: true };
  if (h === "noop" || !h) return { ok: true };
  throw Error(`no local handler registered: ${h}`);
}
function receipt(inv, status, outputs = [], error = null, side_effects = []) {
  return {
    call_id: inv.call_id,
    component: inv.component,
    status,
    outputs,
    evidence_refs: [],
    side_effects,
    retryable: false,
    error,
    adapter_version: VERSION,
    runtime_version: VERSION,
  };
}
function find(log, cid) {
  const c = state(log)[cid];
  if (!c) throw Error(`unknown component ${cid}`);
  return c;
}
function invoke(log, inv, actor = "cli", stack = []) {
  if (!inv?.component || !inv.call_id || !inv.idempotency_key)
    throw Error("invocation requires call_id, component, idempotency_key");
  const previous = replay(log).calls.find((x) => x.idempotency_key === inv.idempotency_key);
  if (previous) throw Error(`duplicate idempotency key ${inv.idempotency_key}`);
  const c = find(log, inv.component);
  if (TERMINAL.has(c.state) || c.enabled === false) throw Error(`component ${c.id} is ${c.state}`);
  if (stack.includes(c.id)) throw Error("skill bundle cycle");
  checkScope(c, inv.scope);
  const declared = new Set(c.writes ?? []);
  for (const w of inv.writes ?? [])
    if (![...declared].some((x) => scopeAllowed(x, w) || x === w)) throw Error(`undeclared write ${w}`);
  append(log, { type: "component.invocation", actor, invocation: inv });
  let rec;
  try {
    if (c.kind === "skill") {
      const children = [];
      for (const ref of [...(c.tools ?? []), ...(c.hooks ?? [])]) {
        const child = typeof ref === "string" ? ref : ref.id;
        const ci = {
          call_id: id("call"),
          component: child,
          actor: inv.actor ?? actor,
          scope: inv.scope,
          input: inv.input,
          deadline: inv.deadline,
          idempotency_key: `${inv.idempotency_key}:${child}`,
        };
        try {
          children.push(invoke(log, ci, actor, [...stack, c.id]));
        } catch (e) {
          children.push(receipt(ci, "rejected", [], e.message));
        }
      }
      rec = receipt(inv, "succeeded", children);
    } else rec = receipt(inv, "succeeded", [handler(c, inv.input, inv)]);
  } catch (e) {
    rec = receipt(inv, e.message?.startsWith("no local") ? "failed" : "failed", [], e.message);
  }
  append(log, { type: "component.receipt", actor, receipt: { ...rec, idempotency_key: inv.idempotency_key } });
  return rec;
}
function emit(log, event, actor = "cli") {
  const es = append(log, { type: "event.emitted", actor, event });
  for (const c of Object.values(state(log))) {
    if (c.kind !== "hook" || TERMINAL.has(c.state) || c.enabled === false || !(c.triggers ?? []).includes(event.type))
      continue;
    const candidate = {
      hook_id: c.id,
      source_event_id: es.event_id,
      candidate: { event_type: event.type, payload: event.payload ?? event },
      proposal_only: true,
    };
    append(log, { type: "hook.proposal", actor, ...candidate });
  }
  return es;
}
function lifecycle(log, cid, action, reason = "") {
  const c = find(log, cid);
  if (!["enable", "disable", "revoke"].includes(action)) throw Error("invalid lifecycle action");
  if (action === "enable" && c.state === "revoked") throw Error("component is permanently revoked");
  append(log, { type: "component.lifecycle", component_id: cid, action, reason });
}
function register(log, file) {
  const m = manifest(readJson(file));
  if (state(log)[m.id]) throw Error(`component already registered: ${m.id}`);
  append(log, { type: "component.registered", manifest: m });
  return m;
}
function selfTest() {
  const d = fs.mkdtempSync(path.join(process.env.TEMP ?? ".", "aperture-loopback-")),
    log = path.join(d, "events.jsonl");
  const write = (n, o) => {
    const f = path.join(d, n);
    fs.writeFileSync(f, JSON.stringify(o, null, 2));
    return f;
  };
  const tool = {
    kind: "tool",
    id: "demo.echo",
    version: "0.3.0",
    scope: "project",
    reads: ["project"],
    writes: [],
    side_effect: "none",
    handler: "echo",
  };
  const hook = {
    kind: "hook",
    id: "demo.on-message",
    version: "0.3.0",
    scope: "project",
    triggers: ["user.message"],
    reads: ["project"],
    writes: [],
    handler: "proposal",
  };
  const skill = {
    kind: "skill",
    id: "demo.bundle",
    version: "0.3.0",
    scope: "project",
    tools: ["demo.echo"],
    hooks: [],
    lifecycle: "enabled",
  };
  for (const [n, m] of [
    ["tool.json", tool],
    ["hook.json", hook],
    ["skill.json", skill],
  ])
    register(log, write(n, m));
  const r1 = invoke(log, {
    call_id: "call-tool",
    component: "demo.echo",
    actor: "test",
    scope: "project",
    input: { value: "ok" },
    deadline: "2030-01-01T00:00:00Z",
    idempotency_key: "idem-tool",
  });
  if (r1.status !== "succeeded") throw Error("tool failed");
  emit(log, { type: "user.message", payload: { text: "hi" } }, "test");
  const r2 = invoke(log, {
    call_id: "call-skill",
    component: "demo.bundle",
    actor: "test",
    scope: "project",
    input: { value: "skill" },
    deadline: "2030-01-01T00:00:00Z",
    idempotency_key: "idem-skill",
  });
  if (r2.status !== "succeeded" || !r2.outputs[0]?.outputs) throw Error("skill failed");
  let bad = false;
  try {
    invoke(log, {
      call_id: "bad-scope",
      component: "demo.echo",
      scope: "private",
      input: {},
      idempotency_key: "idem-bad",
    });
  } catch (e) {
    bad = true;
  }
  if (!bad) throw Error("scope mismatch accepted");
  bad = false;
  try {
    invoke(log, { call_id: "dup", component: "demo.echo", scope: "project", input: {}, idempotency_key: "idem-tool" });
  } catch (e) {
    bad = true;
  }
  if (!bad) throw Error("duplicate accepted");
  lifecycle(log, "demo.echo", "revoke", "test");
  bad = false;
  try {
    lifecycle(log, "demo.echo", "enable", "should fail");
  } catch (e) {
    bad = true;
  }
  if (!bad) throw Error("revoked component was re-enabled");
  bad = false;
  try {
    invoke(log, {
      call_id: "after-revoke",
      component: "demo.echo",
      scope: "project",
      input: {},
      idempotency_key: "idem-after",
    });
  } catch (e) {
    bad = true;
  }
  if (!bad) throw Error("revoked invocation accepted");
  const s = replay(log);
  if (s.components["demo.echo"].state !== "revoked" || s.proposals.length !== 1 || s.calls.length < 3)
    throw Error("replay mismatch");
  console.log(
    JSON.stringify(
      {
        ok: true,
        log,
        events: s.events,
        proposal_events: s.proposals.length,
        call_outcomes: s.calls.map((x) => [x.call_id, x.status]),
        enabled_state: Object.fromEntries(Object.entries(s.components).map(([k, v]) => [k, v.state])),
      },
      null,
      2,
    ),
  );
}
function usage() {
  console.log("node aperture-loopback.mjs register|enable|disable|emit|invoke|replay|self-test ...");
}
try {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "register") {
    console.log(JSON.stringify(register(a[0], a[1]), null, 2));
  } else if (cmd === "enable" || cmd === "disable") {
    lifecycle(a[0], a[1], cmd, a[2] ?? "");
    console.log(JSON.stringify(replay(a[0]), null, 2));
  } else if (cmd === "revoke") {
    lifecycle(a[0], a[1], "revoke", a[2] ?? "");
  } else if (cmd === "emit") {
    console.log(JSON.stringify(emit(a[0], readJson(a[1])), null, 2));
  } else if (cmd === "invoke") {
    const i = readJson(a[1]);
    console.log(JSON.stringify(invoke(a[0], i, i.actor ?? "cli"), null, 2));
  } else if (cmd === "replay") {
    console.log(JSON.stringify(replay(a[0]), null, 2));
  } else if (cmd === "self-test") selfTest();
  else usage();
} catch (e) {
  console.error(e.stack ?? e.message);
  process.exitCode = 1;
}
