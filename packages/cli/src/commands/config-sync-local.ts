import {
  assertDiscoveryNotSuspiciouslyEmpty,
  assertPruneSafe,
  isGeneratorOwned,
  pruneOwnedOnly,
  upsertManagedFields,
} from "@penumbra/config";
import {
  type AgentConfig,
  type AgentsConfig,
  AgentsConfigSchema,
  type RoutingConfig,
  RoutingConfigSchema,
} from "@penumbra/config";
import {
  collectLlamactlInventory,
  type LlamactlInventory,
  type LlamactlModelInventory,
  resolveDaemonStorageRoot,
} from "@penumbra/core";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

import { executeConfigSplitWrite } from "./config-split.js";

const PROVENANCE_SOURCE = "llamactl-sync-local";
const DEFAULT_PROXY_BASE_URL = "http://127.0.0.1:7944";
const EXPERIMENTAL_TAG = "experimental";
const PINNED_ONLY_TAG = "pinned-only";

export interface ConfigSyncLocalResult {
  exitCode: number;
  stdout: string[];
  stderr: string[];
}

export interface RunConfigSyncLocalOpts {
  apply?: boolean;
  dryRun?: boolean;
  configDir?: string;
  env?: Record<string, string | undefined>;
  inventory?: () => Promise<LlamactlInventory>;
  reloadConfig?: () => Promise<unknown>;
  validateAgentsConfig?: (value: unknown) => AgentsConfig;
  storageRoot?: string;
}

interface GeneratedSeat {
  name: string;
  model: LlamactlModelInventory;
  baseUrl: string;
  nodeName: string;
  capacityGroup?: NonNullable<AgentConfig["capacity_group"]>;
  logicalSeat?: {
    kind: "effort" | "physical";
    effort?: string;
    isDefault: boolean;
    hasCapacity: boolean;
    runtime?: string;
  };
}

function resolveConfigDir(env: Record<string, string | undefined>): string {
  if (env.PENUMBRA_CONFIG_DIR && env.PENUMBRA_CONFIG_DIR.length > 0) return env.PENUMBRA_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0) {
    return join(env.XDG_CONFIG_HOME, "penumbra");
  }
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
  return join(home, ".config", "penumbra");
}

function slugifySeatPart(value: string): string {
  return stripModelFileExtension(value)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 80);
}

function stripModelFileExtension(id: string): string {
  const lower = id.toLowerCase();
  if (
    lower.endsWith(".gguf") ||
    lower.endsWith(".ggml") ||
    lower.endsWith(".safetensors") ||
    lower.endsWith(".onnx") ||
    lower.endsWith(".bin") ||
    lower.endsWith(".pt") ||
    lower.endsWith(".pth") ||
    lower.endsWith(".ckpt")
  ) {
    return id.slice(0, id.lastIndexOf("."));
  }
  return id;
}

function modelSeatIdSource(modelId: string): string {
  const slash = modelId.lastIndexOf("/");
  if (slash < 0) return modelId;
  if (slash === modelId.length - 1) return modelId.slice(0, -1);
  return modelId.slice(0, slash);
}

function generatedSeatForModel(model: LlamactlModelInventory): GeneratedSeat {
  const slug = slugifySeatPart(modelSeatIdSource(model.id)) || "model";
  const nodeName = model.node?.name ?? model.owned_by ?? "local";
  return {
    name: `local-${slug}-http`,
    model,
    baseUrl: model.node?.endpoint ?? DEFAULT_PROXY_BASE_URL,
    nodeName,
  };
}

interface LogicalBackendInfo {
  backend: string;
  of: string;
  ownerKey: string;
  entries: LlamactlModelInventory[];
  capacityGroup?: NonNullable<AgentConfig["capacity_group"]>;
  runtime?: string;
  defaultEffort?: string;
}

interface LogicalVariantGroup {
  backendInfo: LogicalBackendInfo;
  effort: string;
  publicId: string;
  representative: LlamactlModelInventory;
  isDefault: boolean;
  runtime?: string;
  experimental: boolean;
}

interface LogicalInventoryIndex {
  backends: Map<string, LogicalBackendInfo>;
  capacities: Map<string, number>;
  variantEntries: Map<string, LlamactlModelInventory[]>;
}

function inventoryOwnerKey(model: LlamactlModelInventory): string {
  return model.owned_by ?? model.node?.name ?? "";
}

function logicalSourceAlias(of: string): string {
  return of.split("/").filter(Boolean).at(-1) ?? of;
}

function advertisedLogicalCapacity(
  logical: NonNullable<LlamactlModelInventory["logical"]>,
): number | undefined {
  return logical.maxSessions ?? logical.maxConcurrency;
}

function firstRuntime(entries: readonly LlamactlModelInventory[]): string | undefined {
  return entries.find((entry) => entry.runtime !== undefined)?.runtime;
}

function explicitEffortEntry(
  entries: readonly LlamactlModelInventory[],
  effort: string,
): LlamactlModelInventory | undefined {
  return entries.find((entry) => entry.id.endsWith(`@${effort}`));
}

function logicalVariantRepresentative(
  entries: readonly LlamactlModelInventory[],
  effort: string,
): LlamactlModelInventory {
  const representative =
    explicitEffortEntry(entries, effort) ??
    entries.find((entry) => entry.logical?.default === true) ??
    entries[0];
  if (!representative) throw new Error("logical variant group has no inventory entries");
  return representative;
}

function logicalEffortPublicId(
  entries: readonly LlamactlModelInventory[],
  effort: string,
  of: string,
): string {
  const explicit = explicitEffortEntry(entries, effort);
  if (explicit) return explicit.id;
  const bareAlias = entries.find((entry) => !entry.id.includes("@"))?.id;
  return `${bareAlias ?? logicalSourceAlias(of)}@${effort}`;
}

function buildLogicalVariantGroup(
  backendInfo: LogicalBackendInfo,
  effort: string,
  entries: LlamactlModelInventory[],
): LogicalVariantGroup {
  const runtime = firstRuntime(entries);
  return {
    backendInfo,
    effort,
    publicId: logicalEffortPublicId(entries, effort, backendInfo.of),
    representative: logicalVariantRepresentative(entries, effort),
    isDefault: backendInfo.defaultEffort === effort,
    ...(runtime !== undefined ? { runtime } : {}),
    experimental: entries.some((entry) => entry.experimental === true),
  };
}

function logicalBackendInfoFor(
  index: LogicalInventoryIndex,
  model: LlamactlModelInventory,
  logical: NonNullable<LlamactlModelInventory["logical"]>,
): LogicalBackendInfo {
  const existing = index.backends.get(logical.backend);
  if (existing) return existing;
  const created: LogicalBackendInfo = {
    backend: logical.backend,
    of: logical.of,
    ownerKey: inventoryOwnerKey(model),
    entries: [],
  };
  index.backends.set(logical.backend, created);
  return created;
}

function indexLogicalModel(index: LogicalInventoryIndex, model: LlamactlModelInventory): void {
  const logical = model.logical;
  if (!logical) return;
  const backendInfo = logicalBackendInfoFor(index, model, logical);
  backendInfo.entries.push(model);
  if (backendInfo.runtime === undefined && model.runtime !== undefined) {
    backendInfo.runtime = model.runtime;
  }
  const capacity = advertisedLogicalCapacity(logical);
  if (!index.capacities.has(logical.backend) && capacity !== undefined) {
    index.capacities.set(logical.backend, capacity);
  }
  if (logical.default === true && backendInfo.defaultEffort === undefined) {
    backendInfo.defaultEffort = logical.reasoningEffort;
  }
  const variantKey = `${logical.backend}\0${logical.reasoningEffort}`;
  const entries = index.variantEntries.get(variantKey);
  if (entries) entries.push(model);
  else index.variantEntries.set(variantKey, [model]);
}

function indexLogicalModels(models: readonly LlamactlModelInventory[]): LogicalInventoryIndex {
  const index: LogicalInventoryIndex = {
    backends: new Map<string, LogicalBackendInfo>(),
    capacities: new Map<string, number>(),
    variantEntries: new Map<string, LlamactlModelInventory[]>(),
  };
  for (const model of models) indexLogicalModel(index, model);
  return index;
}

function applyLogicalCapacities(index: LogicalInventoryIndex): void {
  for (const backendInfo of index.backends.values()) {
    const capacity = index.capacities.get(backendInfo.backend);
    if (capacity === undefined) continue;
    backendInfo.capacityGroup = {
      id: `llamactl:${backendInfo.backend}`,
      max_in_flight: capacity,
    };
  }
}

function buildLogicalVariants(index: LogicalInventoryIndex): LogicalVariantGroup[] {
  const variants: LogicalVariantGroup[] = [];
  for (const entries of index.variantEntries.values()) {
    const logical = entries[0]?.logical;
    if (!logical) continue;
    const backendInfo = index.backends.get(logical.backend);
    if (!backendInfo) continue;
    variants.push(buildLogicalVariantGroup(backendInfo, logical.reasoningEffort, entries));
  }
  return variants;
}

function collectLogicalInventoryData(models: readonly LlamactlModelInventory[]): {
  backendInfos: LogicalBackendInfo[];
  variants: LogicalVariantGroup[];
} {
  const index = indexLogicalModels(models);
  applyLogicalCapacities(index);
  return { backendInfos: [...index.backends.values()], variants: buildLogicalVariants(index) };
}

function logicalBackendForPhysicalModel(
  model: LlamactlModelInventory,
  backendInfos: readonly LogicalBackendInfo[],
): LogicalBackendInfo | undefined {
  const candidates = backendInfos.filter(
    (info) => model.id === info.of || model.id === logicalSourceAlias(info.of),
  );
  if (candidates.length === 0) return undefined;
  const ownerKey = inventoryOwnerKey(model);
  return (
    candidates.find((info) => ownerKey !== "" && info.ownerKey === ownerKey) ??
    candidates.find((info) => info.ownerKey === "") ??
    candidates[0]
  );
}

function generatedPhysicalSeatForLogicalModel(
  model: LlamactlModelInventory,
  backendInfo: LogicalBackendInfo,
): GeneratedSeat {
  const runtime = model.runtime ?? backendInfo.runtime;
  const experimental =
    model.experimental === true || backendInfo.entries.some((entry) => entry.experimental === true);
  const effectiveModel: LlamactlModelInventory = {
    ...model,
    id: backendInfo.of,
    ...(runtime !== undefined ? { runtime } : {}),
    ...(experimental ? { experimental: true } : {}),
  };
  const logicalNode = backendInfo.entries.find((entry) => entry.node)?.node;
  const slug = slugifySeatPart(backendInfo.of) || "model";
  return {
    name: `local-${slug}-http`,
    model: effectiveModel,
    baseUrl: model.node?.endpoint ?? logicalNode?.endpoint ?? DEFAULT_PROXY_BASE_URL,
    nodeName:
      model.node?.name ??
      model.owned_by ??
      logicalNode?.name ??
      backendInfo.entries[0]?.owned_by ??
      "local",
    ...(backendInfo.capacityGroup ? { capacityGroup: backendInfo.capacityGroup } : {}),
    logicalSeat: {
      kind: "physical",
      isDefault: false,
      hasCapacity: backendInfo.capacityGroup !== undefined,
      ...(runtime !== undefined ? { runtime } : {}),
    },
  };
}

function generatedSeatForLogicalVariant(group: LogicalVariantGroup): GeneratedSeat {
  const representative = group.representative;
  const effectiveModel: LlamactlModelInventory = {
    ...representative,
    id: group.publicId,
    ...(group.runtime !== undefined ? { runtime: group.runtime } : {}),
    ...(group.experimental ? { experimental: true } : {}),
  };
  const slug = slugifySeatPart(group.backendInfo.of) || "model";
  return {
    name: `local-${slug}-${group.effort}-http`,
    model: effectiveModel,
    baseUrl: representative.node?.endpoint ?? DEFAULT_PROXY_BASE_URL,
    nodeName: representative.node?.name ?? representative.owned_by ?? "local",
    ...(group.backendInfo.capacityGroup ? { capacityGroup: group.backendInfo.capacityGroup } : {}),
    logicalSeat: {
      kind: "effort",
      effort: group.effort,
      isDefault: group.isDefault,
      hasCapacity: group.backendInfo.capacityGroup !== undefined,
      ...(group.runtime !== undefined ? { runtime: group.runtime } : {}),
    },
  };
}

function generatedSeatsForInventory(models: readonly LlamactlModelInventory[]): GeneratedSeat[] {
  const { backendInfos, variants } = collectLogicalInventoryData(models);
  const seats: GeneratedSeat[] = [];
  const logicalPhysicalKeys = new Set<string>();

  for (const model of models) {
    if (model.logical) continue;
    const backendInfo = logicalBackendForPhysicalModel(model, backendInfos);
    if (!backendInfo) {
      seats.push(generatedSeatForModel(model));
      continue;
    }
    const physicalKey = `${backendInfo.of}\0${inventoryOwnerKey(model)}`;
    if (logicalPhysicalKeys.has(physicalKey)) continue;
    logicalPhysicalKeys.add(physicalKey);
    seats.push(generatedPhysicalSeatForLogicalModel(model, backendInfo));
  }

  for (const variant of variants) seats.push(generatedSeatForLogicalVariant(variant));
  return seats;
}

function defaultsForModel(
  modelId: string,
  experimental: boolean,
): Pick<AgentConfig, "roles" | "tags" | "description" | "quirks"> {
  const lower = modelId.toLowerCase();
  if (experimental) {
    const isEmbedding = lower.includes("embed") || lower.includes("bge");
    return {
      roles: [],
      tags: isEmbedding
        ? ["local", "embedding", EXPERIMENTAL_TAG, PINNED_ONLY_TAG]
        : ["local", EXPERIMENTAL_TAG, PINNED_ONLY_TAG],
      description: `Local served model ${modelId} (llamactl qualification: experimental)`,
      quirks: [
        "llamactl marks this model experimental; no roles are assigned so only an explicit pin dispatches to it.",
      ],
    };
  }
  if (lower.includes("embed") || lower.includes("bge")) {
    return {
      roles: ["embedder"],
      tags: ["local", "embedding"],
      description: `Local served model ${modelId}`,
      quirks: ["Generated by penumbra config sync-local; verify before broad routing."],
    };
  }
  if (lower.includes("code") || lower.includes("coder")) {
    return {
      roles: ["executor", "reviewer"],
      tags: ["local", "coding"],
      description: `Local served model ${modelId}`,
      quirks: ["Generated by penumbra config sync-local; benchmark before premium routing."],
    };
  }
  return {
    roles: ["executor"],
    tags: ["local"],
    description: `Local served model ${modelId}`,
    quirks: ["Generated by penumbra config sync-local; benchmark before premium routing."],
  };
}

const MANAGED_FIELDS = [
  "name",
  "adapter",
  "api_provider",
  "pricing_mode",
  "options.baseUrl",
  "options.model",
  "options.apiKeyKeychain",
] as const;

// Narrower than MANAGED_FIELDS (which also drives the actual upsert merge):
// this is only the provenance stamp recorded on a freshly generated seat, and
// must stay pinned to what sync-local has always stamped.
const STAMPED_MANAGED_FIELDS = [
  "options.baseUrl",
  "options.model",
  "options.apiKeyKeychain",
] as const;

function withTags(base: readonly string[], additions: readonly string[]): string[] {
  const tags = [...base];
  for (const tag of additions) {
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function rolesAndTagsForGeneratedSeat(
  generated: GeneratedSeat,
  defaults: Pick<AgentConfig, "roles" | "tags" | "description" | "quirks">,
): Pick<AgentConfig, "roles" | "tags"> {
  const logicalSeat = generated.logicalSeat;
  if (!logicalSeat) return { roles: defaults.roles, tags: defaults.tags };
  const useDefaultRoles =
    logicalSeat.kind === "effort" && logicalSeat.isDefault && logicalSeat.hasCapacity;
  const baseTags =
    useDefaultRoles || (logicalSeat.kind === "effort" && logicalSeat.isDefault)
      ? (defaults.tags ?? [])
      : ["local"];
  const additions: string[] = [];
  if (!useDefaultRoles) additions.push(PINNED_ONLY_TAG);
  if (logicalSeat.kind === "effort" && !logicalSeat.isDefault && logicalSeat.effort) {
    additions.push(`effort:${logicalSeat.effort}`);
  }
  if (logicalSeat.runtime) additions.push(`runtime:${logicalSeat.runtime}`);
  return {
    roles: useDefaultRoles ? defaults.roles : [],
    tags: withTags(baseTags, additions),
  };
}

function buildGeneratedSeat(generated: GeneratedSeat): AgentConfig {
  const defaults = defaultsForModel(generated.model.id, generated.model.experimental === true);
  const rolesAndTags = rolesAndTagsForGeneratedSeat(generated, defaults);
  return {
    name: generated.name,
    adapter: "openai-compat-http",
    api_provider: "local",
    pricing_mode: "api",
    ...(generated.capacityGroup ? { capacity_group: generated.capacityGroup } : {}),
    roles: rolesAndTags.roles,
    auto_approve_to: [],
    tags: rolesAndTags.tags,
    quirks: defaults.quirks,
    description: defaults.description,
    provenance: {
      source: PROVENANCE_SOURCE,
      managed_fields: [...STAMPED_MANAGED_FIELDS],
    },
    options: {
      baseUrl: generated.baseUrl,
      model: generated.model.id,
      apiKeyKeychain: `llamactl/${generated.nodeName}`,
    },
  };
}

function upsertSeat(existing: AgentConfig | undefined, generated: GeneratedSeat): AgentConfig {
  const experimental = generated.model.experimental === true;
  // A seat that lost its roles entirely (e.g. never set) falls back to
  // model-inferred defaults instead of being upserted into a roleless seat;
  // an experimental model always owns roles so the qualification can strip
  // hand-tuned roles down to pinned-only. A seat pinned to pinned-only
  // without the sync-written experimental marker is a hand-pin: its empty
  // roles are deliberate and stay untouched.
  const existingTags = existing?.tags ?? [];
  const handPinnedOnly =
    existingTags.includes(PINNED_ONLY_TAG) && !existingTags.includes(EXPERIMENTAL_TAG);
  const managedFields: string[] = [...MANAGED_FIELDS];
  if (generated.logicalSeat) managedFields.push("capacity_group");
  if (
    experimental ||
    generated.logicalSeat?.kind === "physical" ||
    generated.logicalSeat?.hasCapacity === false ||
    (!handPinnedOnly && existing?.roles.length === 0)
  ) {
    managedFields.push("roles");
  }
  const merged = upsertManagedFields(existing, buildGeneratedSeat(generated), managedFields);
  const experimentalTagged = applyExperimentalTags(existing, merged, experimental);
  const tagged = applyLogicalSeatTags(experimentalTagged, generated);
  const options = { ...tagged.options };
  delete options.apiKey;
  delete options.apiKeyEnv;
  delete options.apiKeyFile;
  return { ...tagged, options };
}

function applyExperimentalTags(
  existing: AgentConfig | undefined,
  merged: AgentConfig,
  experimental: boolean,
): AgentConfig {
  if (experimental) {
    const tags = [...(merged.tags ?? [])];
    for (const tag of [EXPERIMENTAL_TAG, PINNED_ONLY_TAG]) {
      if (!tags.includes(tag)) tags.push(tag);
    }
    return { ...merged, tags };
  }
  // A model promoted out of experimental loses the qualification tags but
  // keeps any hand-added ones, in order. Only strip when the seat carries
  // the experimental marker sync-local writes — a hand-pinned seat that was
  // never experimental keeps its pinned-only tag.
  if (existing?.tags?.includes(EXPERIMENTAL_TAG) === true) {
    return {
      ...merged,
      tags: (merged.tags ?? []).filter(
        (tag) => tag !== EXPERIMENTAL_TAG && tag !== PINNED_ONLY_TAG,
      ),
    };
  }
  return merged;
}

function applyLogicalSeatTags(merged: AgentConfig, generated: GeneratedSeat): AgentConfig {
  const logicalSeat = generated.logicalSeat;
  if (!logicalSeat) return merged;
  const additions: string[] = [];
  if (logicalSeat.kind === "physical" || !logicalSeat.isDefault || !logicalSeat.hasCapacity) {
    additions.push(PINNED_ONLY_TAG);
  }
  if (logicalSeat.kind === "effort" && !logicalSeat.isDefault && logicalSeat.effort) {
    additions.push(`effort:${logicalSeat.effort}`);
  }
  if (logicalSeat.runtime) additions.push(`runtime:${logicalSeat.runtime}`);
  return { ...merged, tags: withTags(merged.tags ?? [], additions) };
}

function buildSyncedAgentsConfig(
  current: AgentsConfig,
  inventory: LlamactlInventory,
  routing: RoutingConfig,
): {
  config: AgentsConfig;
  upserts: string[];
  prunes: string[];
  pruneSkipped: boolean;
  experimentalSeatNames: Set<string>;
} {
  const handAuthoredModels = new Set(
    current.agents.flatMap((agent) => {
      const model = agent.options.model;
      if (typeof model !== "string") return [];
      return isGeneratorOwned(agent, PROVENANCE_SOURCE) ? [] : [model];
    }),
  );

  const generated = generatedSeatsForInventory(inventory.models).filter(
    (seat) => !handAuthoredModels.has(seat.model.id),
  );
  const generatedNames = new Set(generated.map((seat) => seat.name));
  const upserts: string[] = [];
  const byName = new Map(current.agents.map((agent) => [agent.name, agent] as const));

  for (const seat of generated) {
    byName.set(seat.name, upsertSeat(byName.get(seat.name), seat));
    upserts.push(seat.name);
  }

  // A partial/uncertain inventory (e.g. one node unreachable for this
  // response) must never be read as "these models are gone" — only a fully
  // successful discovery is trustworthy enough to prune on.
  const pruneSkipped = inventory.status !== "ok";
  const { agents, prunes } = pruneSkipped
    ? { agents: [...byName.values()], prunes: [] as string[] }
    : pruneOwnedOnly([...byName.values()], generatedNames, PROVENANCE_SOURCE);
  if (prunes.length > 0) assertPruneSafe(prunes, routing);

  return {
    config: {
      ...current,
      agents,
    },
    upserts,
    prunes,
    pruneSkipped,
    experimentalSeatNames: new Set(
      generated.filter((seat) => seat.model.experimental === true).map((seat) => seat.name),
    ),
  };
}

function readAgentsConfig(configDir: string): AgentsConfig {
  const path = join(configDir, "agents.yaml");
  const parsed = YAML.parse(readFileSync(path, "utf8")) as unknown;
  return AgentsConfigSchema.parse(parsed);
}

// No routing.yaml present means no routing references exist to violate, so an
// absent file resolves to an empty routing config rather than failing sync-local.
function readRoutingConfig(configDir: string): RoutingConfig {
  const path = join(configDir, "routing.yaml");
  if (!existsSync(path)) return RoutingConfigSchema.parse({});
  const parsed = YAML.parse(readFileSync(path, "utf8")) as unknown;
  return RoutingConfigSchema.parse(parsed);
}

async function defaultReloadConfig(storageRoot: string): Promise<unknown> {
  const portPath = join(storageRoot, "port");
  const tokenPath = join(storageRoot, "token");
  if (!existsSync(portPath) || !existsSync(tokenPath)) {
    return { skipped: "daemon metadata not found" };
  }
  const port = Number(readFileSync(portPath, "utf8").trim());
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || token.length === 0) {
    return { skipped: "daemon metadata invalid" };
  }
  const response = await fetch(`http://127.0.0.1:${String(port)}/agentchat/reload`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) return { skipped: `daemon reload returned HTTP ${String(response.status)}` };
  return await response.json();
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve the existing config-sync orchestration while grandfathering its pre-existing complexity.
export async function runConfigSyncLocal(
  opts: RunConfigSyncLocalOpts = {},
): Promise<ConfigSyncLocalResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const env = opts.env ?? process.env;
  const configDir = opts.configDir ?? resolveConfigDir(env);
  const validateAgentsConfig =
    opts.validateAgentsConfig ?? ((value): AgentsConfig => AgentsConfigSchema.parse(value));
  const dryRun = opts.dryRun === true || opts.apply !== true;

  let current: AgentsConfig;
  try {
    current = readAgentsConfig(configDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.push(
      `penumbra config sync-local: failed to read ${join(configDir, "agents.yaml")}: ${message}`,
    );
    return { exitCode: 1, stdout, stderr };
  }

  const inventory = await (
    opts.inventory ?? ((): Promise<LlamactlInventory> => collectLlamactlInventory({ env }))
  )();
  if (inventory.messages.length > 0) stdout.push(...inventory.messages);
  if (inventory.models.length === 0) {
    try {
      // Zero nodes configured means there is genuinely no local infra to
      // discover models from; that empty result is authoritative. Zero
      // models with nodes present is suspicious (likely a probe outage) and
      // is called out explicitly, even though neither case writes anything.
      assertDiscoveryNotSuspiciouslyEmpty(inventory.models, {
        controlCheck: () => inventory.nodes.length === 0,
      });
      stdout.push("penumbra config sync-local: no local models discovered; agents.yaml unchanged");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stdout.push(
        `penumbra config sync-local: no local models discovered from ${String(inventory.nodes.length)} configured node(s); agents.yaml unchanged (${message})`,
      );
    }
    return { exitCode: 0, stdout, stderr };
  }

  let config: AgentsConfig;
  let upserts: string[];
  let prunes: string[];
  let pruneSkipped: boolean;
  let experimentalSeatNames: Set<string>;
  try {
    const routing = readRoutingConfig(configDir);
    ({ config, upserts, prunes, pruneSkipped, experimentalSeatNames } = buildSyncedAgentsConfig(
      current,
      inventory,
      routing,
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.push(`penumbra config sync-local: ${message}`);
    return { exitCode: 1, stdout, stderr };
  }
  for (const name of upserts) {
    const marker = experimentalSeatNames.has(name) ? " (experimental: no roles, pinned-only)" : "";
    stdout.push(`${dryRun ? "would upsert" : "upserted"} ${name}${marker}`);
  }
  for (const name of prunes) stdout.push(`${dryRun ? "would prune" : "pruned"} ${name}`);
  if (pruneSkipped) {
    stdout.push(
      `penumbra config sync-local: inventory status is "${inventory.status}"; skipping prune step (partial/uncertain discovery)`,
    );
  }

  let validated: AgentsConfig;
  try {
    validated = validateAgentsConfig(config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.push(`penumbra config sync-local: schema validation failed: ${message}`);
    return { exitCode: 1, stdout, stderr };
  }

  if (dryRun) {
    stdout.push("penumbra config sync-local: dry run; pass --apply to write agents.yaml");
    return { exitCode: 0, stdout, stderr };
  }

  const writeCode = executeConfigSplitWrite([["agents.yaml", validated]], [], configDir);
  if (writeCode !== 0) return { exitCode: writeCode, stdout, stderr };

  try {
    const reload = await (
      opts.reloadConfig ??
      ((): Promise<unknown> =>
        defaultReloadConfig(
          resolveDaemonStorageRoot({ explicit: opts.storageRoot ?? env.PENUMBRA_STORAGE_ROOT }),
        ))
    )();
    if (
      reload &&
      typeof reload === "object" &&
      "skipped" in reload &&
      typeof reload.skipped === "string"
    ) {
      stdout.push(`penumbra config sync-local: daemon reload skipped: ${reload.skipped}`);
    } else {
      stdout.push("penumbra config sync-local: daemon reload requested");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stdout.push(`penumbra config sync-local: daemon reload skipped: ${message}`);
  }

  return { exitCode: 0, stdout, stderr };
}
