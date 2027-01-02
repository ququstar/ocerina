import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../contracts.mjs";
import {
  DecisionError,
  applyActions,
  escalate,
  readCorpseLedger,
  readDecisionReceipts,
  rollbackToCheckpoint0,
  selectMode,
} from "../decision-node.mjs";

const DECISION_COMMANDS = new Set(["decide", "assist-check", "rollback", "escalate", "receipts"]);

function readDecisionFile(file, label) {
  if (!file) throw new DecisionError("SCHEMA_INVALID", `${label} is required`);
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  } catch {
    throw new DecisionError("SCHEMA_INVALID");
  }
}

function syntheticCheckpoint({ checkpoint_id, request = null, companion = null, receipts = [] } = {}) {
  const last = receipts.filter((item) => item.checkpoint_id === checkpoint_id).at(-1);
  return {
    checkpoint_id,
    session_id: request?.session_id ?? last?.session_id ?? "cli-session",
    task_id: request?.task_id ?? last?.task_id ?? "cli-task",
    context_root_hash: request?.context_root_hash ?? request?.worldline?.hash
      ?? last?.worldline_after ?? sha256({ checkpoint_id }),
    created_at: last?.timestamp ?? new Date().toISOString(),
    budget: request?.budget ?? { ms_left: 1, tokens_left: 1, retries_left: 1 },
    capabilities: request?.capabilities ?? {
      editable_context: true, kv_branch: true, lora_hotswap: true, strict_json: true,
    },
    excluded_modes: last?.excluded_modes ?? [],
    receipt_head: last?.receipt_hash ?? "0".repeat(64),
    companion: companion ? path.resolve(companion) : null,
  };
}

export function runDecisionCommand(cmd, opts) {
  if (!DECISION_COMMANDS.has(cmd)) return false;
  const companionDir = opts.companion ? path.resolve(opts.companion) : null;
  if (cmd === "receipts") {
    if (!companionDir) throw new DecisionError("SCHEMA_INVALID");
    console.log(JSON.stringify({ receipts: readDecisionReceipts(companionDir) }));
    return true;
  }
  if (cmd === "decide") {
    const checkpoint = readDecisionFile(opts.checkpoint, "checkpoint");
    const targetCompanion = companionDir ?? (checkpoint?.companion ? path.resolve(checkpoint.companion) : null);
    if (targetCompanion) {
      checkpoint.companion = targetCompanion;
      const receipts = readDecisionReceipts(targetCompanion);
      const hasOrigin = receipts.some(
        (item) => item.checkpoint_id === checkpoint.checkpoint_id && item.event === "checkpoint.created",
      );
      if (!hasOrigin) throw new DecisionError("CHECKPOINT_NOT_FOUND");
    }
    const proposal = readDecisionFile(opts.proposal, "proposal");
    if (opts.mode) {
      if (!["minimal", "guarded", "lora_assist"].includes(opts.mode)) {
        throw new DecisionError("SCHEMA_INVALID");
      }
      proposal.mode = opts.mode;
    }
    const result = selectMode(checkpoint, proposal);
    if (!result.ok) throw new DecisionError(result.code);
    console.log(JSON.stringify({
      ok: true,
      decision_id: result.decision.decision_id,
      mode: result.decision.mode,
      checkpoint_id: result.decision.checkpoint_id,
      receipt: result.receipt,
    }));
    return true;
  }
  if (cmd === "assist-check") {
    const request = readDecisionFile(opts.request, "request");
    const response = readDecisionFile(opts.response, "response");
    const receipts = companionDir ? readDecisionReceipts(companionDir) : [];
    const checkpoint = request.checkpoint
      ? { ...request.checkpoint, ...(companionDir ? { companion: companionDir } : {}) }
      : syntheticCheckpoint({
        checkpoint_id: request.checkpoint_id, request, companion: companionDir, receipts,
      });
    const result = applyActions({ request, response, checkpoint, companion: companionDir });
    if (!result.ok) throw new DecisionError(result.code);
    console.log(JSON.stringify({ ok: true, actions: result.actions, receipt: result.receipt }));
    return true;
  }
  if (!companionDir) throw new DecisionError("SCHEMA_INVALID");
  if (!opts.checkpoint) throw new DecisionError("CHECKPOINT_NOT_FOUND");
  const receipts = readDecisionReceipts(companionDir);
  if (!receipts.some((item) => item.checkpoint_id === opts.checkpoint)) {
    throw new DecisionError("CHECKPOINT_NOT_FOUND");
  }
  const checkpoint = syntheticCheckpoint({
    checkpoint_id: opts.checkpoint, companion: companionDir, receipts,
  });
  if (cmd === "rollback") {
    const corpse = readCorpseLedger(companionDir).find((item) => item.corpse_id === opts.corpse);
    if (!corpse || corpse.checkpoint_id !== opts.checkpoint) {
      throw new DecisionError("CORPSE_NOT_FOUND");
    }
    const result = rollbackToCheckpoint0({
      checkpoint, corpse, reason: opts.reason, companion: companionDir,
    });
    console.log(JSON.stringify({
      ok: true,
      checkpoint_id: result.checkpoint_id,
      excluded_modes: result.excluded_modes,
      receipt: result,
    }));
    return true;
  }
  const receipt = escalate({ checkpoint, reason: opts.reason, companion: companionDir });
  console.log(JSON.stringify({ ok: true, status: "escalate", receipt }));
  return true;
}
