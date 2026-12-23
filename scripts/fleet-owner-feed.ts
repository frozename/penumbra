import { z } from "zod";

const label = z.string().trim().min(1).max(128);
const artifact = z.string().trim().min(1).max(512);
const epoch = z.number().int().nonnegative();
const positive = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.strictObject({
  seat: label,
  owner: label,
  model: artifact,
  runtimeRevision: label,
  profileDigest: digest,
  resourceGroup: label,
  contextWindowTokens: positive,
  maxOutputTokens: positive,
  capabilities: z.array(label).max(32),
  profile: label,
  workload: label,
  slots: positive,
});
const lease = z.object({
  workload: label,
  phase: z.enum(["open", "draining", "unloaded"]),
  activeLeaseCount: epoch,
  waiters: epoch,
});
const nativeGeneration = z.object({
  workload: label,
  kind: z.enum(["ModelHost", "ModelRun"]),
  specDigest: digest,
  generationId: label,
});
const status = z.object({
  node: label,
  managed: z
    .object({
      ownerNodeId: label,
      ledger: z.enum(["available", "unavailable"]),
      profile: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("selected"), profile: label }),
        z.object({ kind: z.enum(["switching", "unselected", "unknown"]) }),
      ]),
      claims: z.array(
        z.object({ workload: label, state: z.enum(["pending", "resident", "uncertain"]) }),
      ),
    })
    .optional(),
  leases: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("available"),
      scope: z.literal("serving-process"),
      workloads: z.array(lease),
    }),
    z.object({ status: z.literal("unavailable") }),
  ]),
  nativeGenerations: z.array(nativeGeneration).max(128).optional(),
  nativeGenerationsObservedAtMs: epoch.optional(),
});
const generation = z.strictObject({
  owner: label,
  model: artifact,
  runtimeRevision: label,
  profileDigest: digest,
  generationId: label,
  observedAtMs: epoch,
  outcome: z.enum(["passed", "failed"]),
  artifact,
});
const receipt = z.strictObject({
  seat: label,
  generation,
});
const runtimeBinding = generation
  .pick({ model: true, runtimeRevision: true, profileDigest: true })
  .extend({ workload: label });
const owner = z.strictObject({
  observedAtMs: epoch,
  artifact,
  status,
  runtimeBindings: z.array(runtimeBinding).max(128),
});
const source = z.strictObject({
  schemaVersion: z.literal(1),
  bindings: z.array(binding).min(1).max(128),
  owners: z.array(owner).max(128),
  receipts: z.array(receipt).max(128),
});
type Binding = z.infer<typeof binding>;
type Owner = z.infer<typeof owner>;
type Receipt = z.infer<typeof receipt>;
type RuntimeBinding = z.infer<typeof runtimeBinding>;
type Admission = "available" | "blocked" | "unknown";
type Candidate = Omit<Binding, "profile" | "workload" | "slots"> & {
  residency: "resident" | "cold";
  admission: Admission;
  observedAtMs: number;
  artifact: string;
  generationId?: string;
  generation?: z.infer<typeof generation>;
};

function unique<T>(rows: readonly T[], keyFor: (row: T) => string): Map<string, T> {
  const entries = new Map(rows.map((row) => [keyFor(row), row]));
  if (entries.size !== rows.length) throw new Error("duplicate owner evidence identity");
  return entries;
}

function selected(binding: Binding, status: Owner["status"]): boolean {
  const { managed } = status;
  if (managed?.ownerNodeId !== binding.owner || managed.ledger !== "available") return false;
  if (managed.profile.kind !== "selected" || managed.profile.profile !== binding.profile)
    return false;
  const claims = managed.claims.filter((claim) => claim.workload === binding.workload);
  return claims.length === 1 && claims[0]?.state === "resident";
}

function sameProfile(
  binding: Binding,
  observation: Pick<RuntimeBinding, "model" | "profileDigest" | "runtimeRevision">,
): boolean {
  return (
    observation.model === binding.model &&
    observation.profileDigest === binding.profileDigest &&
    observation.runtimeRevision === binding.runtimeRevision
  );
}

function corroborated(
  binding: Binding,
  owner: Owner,
  receipt: Receipt | undefined,
): Receipt["generation"] | undefined {
  const { nativeGenerations, nativeGenerationsObservedAtMs } = owner.status;
  const current = nativeGenerations?.filter((entry) => entry.workload === binding.workload);
  const runtime = owner.runtimeBindings.filter((entry) => entry.workload === binding.workload);
  const generation = receipt?.generation;
  if (!generation || current?.length !== 1 || !current[0] || runtime.length !== 1 || !runtime[0]) {
    return undefined;
  }
  return nativeGenerationsObservedAtMs !== undefined &&
    nativeGenerationsObservedAtMs <= owner.observedAtMs &&
    current[0].specDigest === binding.profileDigest &&
    current[0].generationId === generation.generationId &&
    generation.owner === binding.owner &&
    generation.observedAtMs <= nativeGenerationsObservedAtMs &&
    sameProfile(binding, runtime[0]) &&
    sameProfile(binding, generation)
    ? generation
    : undefined;
}

function availability(
  resident: boolean,
  slot: z.infer<typeof lease> | undefined,
  slots: number,
  proof: Receipt["generation"] | undefined,
): Admission {
  if (!resident || !slot) return "unknown";
  if (slot.phase !== "open" || slot.activeLeaseCount >= slots || slot.waiters > 0) return "blocked";
  return proof?.outcome === "passed" ? "available" : "unknown";
}

function project(binding: Binding, owner: Owner, receipt: Receipt | undefined): Candidate {
  const { workload, profile: _profile, slots, ...identity } = binding;
  const { observedAtMs, artifact, status } = owner;
  const resident = selected(binding, status);
  const rows =
    status.leases.status === "available"
      ? status.leases.workloads.filter((row) => row.workload === workload)
      : [];
  const proof = resident ? corroborated(binding, owner, receipt) : undefined;
  return {
    ...identity,
    residency: resident ? "resident" : "cold",
    admission: availability(resident, rows.length === 1 ? rows[0] : undefined, slots, proof),
    observedAtMs: Math.min(observedAtMs, status.nativeGenerationsObservedAtMs ?? observedAtMs),
    artifact,
    ...(proof ? { generationId: proof.generationId, generation: proof } : {}),
  };
}

export function projectFleetOwnerFeed(input: unknown): {
  schemaVersion: 1;
  candidates: Candidate[];
} {
  const sourceData = source.parse(input);
  const owners = unique(sourceData.owners, (row) => row.status.node);
  const receipts = unique(sourceData.receipts, (row) => row.seat);
  const bindings = unique(sourceData.bindings, (row) => row.seat);
  const candidates = [...bindings.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .flatMap(([seat, binding]) => {
      const owner = owners.get(binding.owner);
      return owner ? [project(binding, owner, receipts.get(seat))] : [];
    });
  return { schemaVersion: 1, candidates };
}

if (import.meta.main) {
  const input = Bun.argv[2];
  if (!input || Bun.argv.length !== 3)
    throw new Error("usage: bun scripts/fleet-owner-feed.ts CAPTURE.json");
  const file = Bun.file(input);
  if (file.size > 2 * 1024 * 1024) throw new Error("owner evidence exceeds 2 MiB");
  process.stdout.write(JSON.stringify(projectFleetOwnerFeed(await file.json()), null, 2) + "\n");
}
