import fs from "node:fs";
import path from "node:path";
import { vaultGcPlan } from "../watch.mjs";
import {
  loadVaultRegistry,
  proposeRoute,
  rollbackRouteCommit,
  validateRouteProposal,
} from "../vault-routing.mjs";
import { pathInside } from "../m2-policy.mjs";
import {
  assembleAcrossVaults,
  assertAbsoluteSafePath,
  discoverVaultRegistry,
  loadTopologySpecFile,
  parseVaultSpecFlag,
  realContained,
} from "../vault-discovery.mjs";
import { defaultVaultRoot } from "./args.mjs";

export function parseDimFlags(rawDims = []) {
  const dims = {};
  for (const entry of rawDims) {
    const raw = String(entry ?? "");
    const eq = raw.indexOf("=");
    if (eq <= 0 || eq === raw.length - 1) {
      throw new Error(`--dim requires key=value: ${raw}`);
    }
    const key = raw.slice(0, eq).trim();
    const val = raw.slice(eq + 1).trim();
    if (!key || !val) throw new Error(`--dim requires non-empty key=value: ${raw}`);
    if (dims[key] === undefined) dims[key] = val;
    else dims[key] = Array.isArray(dims[key]) ? [...dims[key], val] : [dims[key], val];
  }
  return dims;
}

export function resolveAllowedScopes(opts) {
  const list = [...(opts.allowedScopes ?? [])];
  if (opts.scope && !list.includes(opts.scope)) list.push(opts.scope);
  return list.length ? list : null;
}

function readJsonFileOrStdin(arg, label) {
  let text;
  if (arg === "-") {
    text = fs.readFileSync(0, "utf8");
  } else {
    const resolved = path.resolve(arg);
    let stat;
    try { stat = fs.statSync(resolved); } catch { throw new Error(`${label} file not found`); }
    if (!stat.isFile()) throw new Error(`invalid ${label}: expected readable JSON file`);
    text = fs.readFileSync(resolved, "utf8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid ${label}: malformed JSON`);
  }
}

export function readProposalInput(proposalArg) {
  if (!proposalArg) throw new Error("vault validate requires --proposal <file|->");
  const parsed = readJsonFileOrStdin(proposalArg, "proposal");
  if (parsed && typeof parsed === "object" && parsed.proposal && parsed.operation === "vault-propose") {
    return parsed.proposal;
  }
  return parsed;
}

function workspaceAllowedRoots() {
  const raw = process.env.APERTURE_MCP_WORKSPACE_ROOTS ?? "";
  const list = raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
  return list.length ? list : null;
}

function assertRegistryRootCompanionDisjoint(registry) {
  for (const desc of registry.list()) {
    if (desc.companion == null) continue;
    const rootDir = path.resolve(desc.root);
    const compDir = path.resolve(desc.companion);
    if (pathInside(rootDir, compDir) || pathInside(compDir, rootDir)) {
      throw new Error(`vault companion denied: must be disjoint from business root (${desc.vault_id})`);
    }
    if (fs.existsSync(rootDir) && fs.existsSync(compDir)
      && (realContained(rootDir, compDir) || realContained(compDir, rootDir))) {
      throw new Error(`vault companion denied: must be disjoint from business root (${desc.vault_id})`);
    }
  }
}

function assertRegistryRootsContained(registry, allowedRoots) {
  assertRegistryRootCompanionDisjoint(registry);
  if (!allowedRoots?.length) return;
  for (const desc of registry.list()) {
    try {
      assertAbsoluteSafePath(desc.root, `vault ${desc.vault_id} root`, allowedRoots);
      if (desc.companion != null) {
        assertAbsoluteSafePath(desc.companion, `vault ${desc.vault_id} companion`, allowedRoots);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/dangling|unresolvable/i.test(msg)) {
        throw new Error(`vault path denied: dangling symlink (${desc.vault_id})`);
      }
      if (/sensitive/i.test(msg)) {
        throw new Error(`vault path denied: sensitive target (${desc.vault_id})`);
      }
      throw new Error(`vault root denied: outside workspace root (${desc.vault_id})`);
    }
  }
}

function loadRegistryOrDiscover(opts, subcommand) {
  const allowedRoots = workspaceAllowedRoots();
  if (opts.registry) {
    const file = path.resolve(opts.registry);
    if (allowedRoots) assertAbsoluteSafePath(file, "registry", allowedRoots);
    const registry = loadVaultRegistry(file);
    assertRegistryRootsContained(registry, allowedRoots);
    return { registry, file };
  }
  if (opts.spec) {
    const specFile = path.resolve(opts.spec);
    if (allowedRoots) assertAbsoluteSafePath(specFile, "spec", allowedRoots);
    return { registry: loadTopologySpecFile(specFile, { allowedRoots }), file: specFile };
  }
  if (opts.vaultSpecs?.length) {
    return {
      registry: discoverVaultRegistry(opts.vaultSpecs.map(parseVaultSpecFlag), { allowedRoots }),
      file: null,
    };
  }
  throw new Error(`vault ${subcommand} requires --registry <file>`);
}

export function runVaultCommand(subcommand, opts) {
  if (subcommand === "gc") {
    if (!opts.plan) throw new Error("vault gc currently supports read-only --plan only");
    const out = vaultGcPlan({ vaultRoot: opts.vaultRoot ?? defaultVaultRoot() });
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  const baseReadOnly = {
    metadata_only: true,
    read_only: true,
    active_vault_switched: false,
    business_files_touched: [],
    side_effects_performed: [],
  };
  if (subcommand === "discover") {
    if (!opts.spec && !opts.vaultSpecs?.length) {
      throw new Error("vault discover requires --spec <file> or repeatable --vault id=path");
    }
    const allowedRoots = workspaceAllowedRoots();
    if (opts.spec && allowedRoots) assertAbsoluteSafePath(path.resolve(opts.spec), "spec", allowedRoots);
    const registry = opts.spec
      ? loadTopologySpecFile(opts.spec, { allowedRoots })
      : discoverVaultRegistry(opts.vaultSpecs.map(parseVaultSpecFlag), { allowedRoots });
    const home = registry.home(opts.homeVault ?? null);
    const out = {
      operation: "vault-discover",
      schema_version: registry.schema_version,
      registry_hash: registry.registry_hash,
      count: registry.count,
      home_vault_id: home?.vault_id ?? null,
      descriptors: registry.list(),
      ...baseReadOnly,
    };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "rollback") {
    const commitArg = opts.commit ?? opts.positionals.shift();
    if (!commitArg) throw new Error("vault rollback requires --commit <file|->");
    const parsed = readJsonFileOrStdin(commitArg, "commit");
    const commitObj = parsed?.commit ?? parsed;
    const allowedRoots = workspaceAllowedRoots();
    let registry = null;
    if (opts.registry) {
      const regFile = path.resolve(opts.registry);
      if (allowedRoots) assertAbsoluteSafePath(regFile, "registry", allowedRoots);
      registry = loadVaultRegistry(regFile);
      assertRegistryRootsContained(registry, allowedRoots);
    } else if (opts.spec) {
      const specFile = path.resolve(opts.spec);
      if (allowedRoots) assertAbsoluteSafePath(specFile, "spec", allowedRoots);
      registry = loadTopologySpecFile(specFile, { allowedRoots });
    }
    const rollback = rollbackRouteCommit(commitObj, {
      registry,
      homeVaultId: opts.homeVault ?? null,
      revokedVaultIds: opts.revokedVaults ?? [],
      expectedEpoch: Number.isInteger(opts.epoch) ? opts.epoch : null,
      enforceVaultEpoch: Number.isInteger(opts.epoch),
      reason: opts.reason ?? "cli-rollback",
      ...(opts.now ? { now: opts.now } : {}),
    });
    const out = { operation: "vault-rollback", rollback, ...baseReadOnly };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    if (rollback.status !== "rolled_back") process.exitCode = 1;
    return;
  }
  if (!["registry", "list", "propose", "validate", "assemble"].includes(subcommand)) {
    throw new Error("vault supports gc --plan, discover, registry, list, propose, validate, assemble, and rollback");
  }
  const { registry, file: registryFile } = loadRegistryOrDiscover(opts, subcommand);
  const allowedScopes = resolveAllowedScopes(opts);
  if (subcommand === "registry") {
    const home = registry.home(opts.homeVault ?? null);
    const out = {
      operation: "vault-registry",
      schema_version: registry.schema_version,
      registry_file: registryFile,
      registry_hash: registry.registry_hash,
      count: registry.count,
      home_vault_id: home?.vault_id ?? null,
      descriptors: registry.list(),
      ...baseReadOnly,
    };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "list") {
    const vaults = registry.filter({
      kind: opts.kind ?? null,
      status: opts.status ?? null,
      allowedScopes,
      trustMeet: opts.trust ?? null,
    });
    const out = {
      operation: "vault-list",
      schema_version: registry.schema_version,
      registry_hash: registry.registry_hash,
      total: registry.count,
      count: vaults.length,
      filters: {
        kind: opts.kind ?? null,
        status: opts.status ?? null,
        allowed_scopes: allowedScopes,
        trust_meet: opts.trust ?? null,
      },
      vaults,
      ...baseReadOnly,
    };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "propose") {
    const fromVault = opts.fromVault ?? opts.positionals.shift();
    if (!fromVault) throw new Error("vault propose requires --from <vault_id>");
    const proposal = proposeRoute({
      registry,
      currentVaultId: fromVault,
      dimensions: parseDimFlags(opts.dims),
      kind: opts.kind ?? null,
      reason: opts.reason ?? "",
      epoch: Number.isInteger(opts.epoch) ? opts.epoch : null,
      maxHops: Number.isInteger(opts.maxHops) ? opts.maxHops : 3,
      allowedScopes,
      trustMeet: opts.trust ?? null,
      revokedVaultIds: opts.revokedVaults ?? [],
      homeVaultId: opts.homeVault ?? null,
      expiresAt: opts.expiresAt ?? null,
      ...(opts.now ? { now: opts.now } : {}),
    });
    const out = { operation: "vault-propose", proposal, ...baseReadOnly };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  if (subcommand === "validate") {
    const proposal = readProposalInput(opts.proposal ?? opts.positionals.shift());
    const validation = validateRouteProposal(proposal, {
      registry,
      currentVaultId: opts.fromVault ?? undefined,
      epoch: Number.isInteger(opts.epoch) ? opts.epoch : undefined,
      maxHops: Number.isInteger(opts.maxHops) ? opts.maxHops : 3,
      allowedScopes,
      trustMeet: opts.trust ?? null,
      revokedVaultIds: opts.revokedVaults ?? [],
      revokedRouteIds: opts.revokedRoutes ?? [],
      homeVaultId: opts.homeVault ?? null,
      ...(opts.now ? { now: opts.now } : {}),
    });
    const out = { operation: "vault-validate", validation, ...baseReadOnly };
    console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
    return;
  }
  const proposal = opts.proposal ? readProposalInput(opts.proposal) : null;
  const fromVault = opts.fromVault ?? proposal?.current_vault_id ?? registry.home(opts.homeVault ?? null)?.vault_id;
  if (!fromVault) throw new Error("vault assemble requires --from <vault_id>");
  const out = assembleAcrossVaults({
    registry,
    currentVaultId: fromVault,
    proposal,
    query: opts.query ?? "",
    epoch: Number.isInteger(opts.epoch) ? opts.epoch : null,
    trustMeet: opts.trust ?? null,
    allowedScopes,
    revokedVaultIds: opts.revokedVaults ?? [],
    revokedRouteIds: opts.revokedRoutes ?? [],
    revokedPointerIds: opts.revokedPointers ?? [],
    homeVaultId: opts.homeVault ?? null,
    maxHops: Number.isInteger(opts.maxHops) ? opts.maxHops : 3,
    budgetTokens: Number.isInteger(opts.budgetTokens) ? opts.budgetTokens : 320,
    maxPacketsPerVault: Number.isInteger(opts.maxPackets) ? opts.maxPackets : 6,
    nlBridge: opts.nlBridge === true,
    ...(opts.now ? { now: opts.now } : {}),
  });
  console.log(opts.json ? JSON.stringify(out) : JSON.stringify(out, null, 2));
}
