import { COMPLETION_EVIDENCE_EVENT, type ReviewTarget } from "@penumbra/api-contract";
import {
  buildServices,
  insertLane,
  loadSqliteVec,
  migrate,
  ProjectRegistry,
  type Services,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { reviewsCreateRoute } from "@src/routes/reviews.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // The Homebrew SQLite build is optional.
  }
}

export const REVIEW_PROJECT = "review-fixture";
export const IMPLEMENTER = "fixture-executor";
export const REVIEWER = "fixture-reviewer";
export const REVIEW_WORKER = "worker-one";
export const REVIEW_BRANCH = "feature/implementation";
const WORKER_TOKEN_HASH = "fixture-token";

type SeatConfig = NonNullable<NonNullable<Services["agentchatConfig"]>["agents"]>[number];

export interface ReviewRepo {
  repo: string;
  /** The commit the implementer branch was cut from (main's tip). */
  base: string;
  /** The implementer branch head. */
  head: string;
  dispose: () => void;
}

export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** main: one commit; the implementer branch: one commit on top of it. */
export function makeReviewRepo(): ReviewRepo {
  const repo = mkdtempSync(join(tmpdir(), "penumbra-review-request-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "module.txt"), "before\n");
  git(repo, "add", "module.txt");
  git(repo, "commit", "-qm", "Base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-qc", REVIEW_BRANCH);
  writeFileSync(join(repo, "module.txt"), "new implementation\n");
  git(repo, "commit", "-qam", "Implementation");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  return {
    repo,
    base,
    head,
    dispose: (): void => {
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

export function commitOn(repo: string, ref: string, content: string): string {
  git(repo, "switch", "-q", ref);
  writeFileSync(join(repo, "module.txt"), content);
  git(repo, "commit", "-qam", `Change on ${ref}`);
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  return sha;
}

export const DEFAULT_REVIEW_SEATS: SeatConfig[] = [
  { name: IMPLEMENTER, roles: ["executor"], adapter: "claude-cli" },
  {
    name: REVIEWER,
    roles: ["reviewer"],
    adapter: "openai-compat-http",
    pricing_mode: "subscription",
  },
];

/**
 * Registers the project (with or without a configured reviewer), the seats,
 * and one live worker that enforces review_readonly and reports completion
 * evidence, as a reviewer start needs.
 */
export function installReviewProject(
  services: Services,
  repo: string,
  opts: { configuredReviewer?: string; seats?: SeatConfig[] } = {},
): void {
  const project = {
    project_id: REVIEW_PROJECT,
    root_path: repo,
    ...(opts.configuredReviewer === undefined
      ? {}
      : { post_implementation_reviewer: opts.configuredReviewer }),
  };
  const seats = opts.seats ?? DEFAULT_REVIEW_SEATS;
  // Seats a daemon helper already configured (and registered) stay alongside.
  Object.assign(services, {
    projectRegistry: new ProjectRegistry(new Map([[REVIEW_PROJECT, project]])),
    agentchatConfig: {
      default_roles: {},
      ...services.agentchatConfig,
      agents: [...(services.agentchatConfig?.agents ?? []), ...seats],
    },
    ...(services.agentRegistry === null
      ? {}
      : { agentRegistry: [...services.agentRegistry, ...seats.map((seat) => seat.name)] }),
  });
  services.db.run(
    `INSERT OR REPLACE INTO worker_tokens (token_hash, worker_id, issued_at, last_seen_at, metadata_json)
       VALUES (?, ?, ?, ?, ?)`,
    [
      WORKER_TOKEN_HASH,
      REVIEW_WORKER,
      Date.now(),
      Date.now(),
      JSON.stringify({
        enforces_permission_profiles: ["review_readonly"],
        supports_completion_evidence: true,
      }),
    ],
  );
}

export interface SeedImplementer {
  handoffId?: string;
  laneId?: string;
  taskClass?: "STANDARD" | "TRIVIAL" | "BOUNDARY";
  status?: string;
  taskType?: string;
  resolvedAt?: string;
  /** The worker-attested target, recorded as the daemon's completion route does. */
  evidence?: ReviewTarget;
  lane?: boolean;
}

export function seedImplementer(services: Services, seed: SeedImplementer = {}): string {
  const handoffId = seed.handoffId ?? "implementation";
  const now = services.clock().toISOString();
  services.db.run(
    `INSERT INTO handoffs (handoff_id, ts, project_id, conversation_id, from_agent, to_agent, message,
       status, chain_task_type, use_worktree, branch_name, worker_id, resolved_at)
       VALUES (?, ?, ?, 'implementer-conversation', 'operator', ?, 'Implement the change',
         ?, ?, 1, ?, ?, ?)`,
    [
      handoffId,
      now,
      REVIEW_PROJECT,
      IMPLEMENTER,
      seed.status ?? "completed",
      seed.taskType ?? "implement_small",
      REVIEW_BRANCH,
      REVIEW_WORKER,
      seed.resolvedAt ?? now,
    ],
  );
  if (seed.lane !== false) {
    insertLane(services.db, {
      lane_id: seed.laneId ?? "lane-impl",
      ts_opened: now,
      task_class: seed.taskClass ?? "STANDARD",
      implementer_handoff: handoffId,
    });
  }
  if (seed.evidence !== undefined) {
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      worker_id: REVIEW_WORKER,
      source: "daemon",
      kind: COMPLETION_EVIDENCE_EVENT,
      ts: now,
      meta: { attempt: 1, result: { kind: "implementation", target: seed.evidence } },
    });
  }
  return handoffId;
}

/** A request carrying the given principal, as the auth layer leaves it. */
export function principalRequest(
  url: string,
  body: unknown,
  principal: "worker" | "shared",
  headers: Record<string, string> = {},
): Request {
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  setPrincipalForTest(
    req,
    principal === "shared"
      ? { kind: "shared", via: "config" }
      : { kind: "worker", worker_id: REVIEW_WORKER, token_hash: WORKER_TOKEN_HASH },
  );
  return req;
}

export const REVIEW_KEY = "review-request-key-0001";

export interface ReviewFixture extends ReviewRepo {
  services: Services;
}

export interface ReviewServicesOptions {
  flag?: boolean;
  configuredReviewer?: string;
  seats?: SeatConfig[];
}

/** In-memory services with the review project installed; disposers go on `cleanup`. */
export function setupReviewServices(
  cleanup: (() => void)[],
  opts: ReviewServicesOptions = {},
): ReviewFixture {
  const repo = makeReviewRepo();
  cleanup.push(repo.dispose);
  const db = new Database(":memory:");
  cleanup.push(() => {
    db.close();
  });
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const services = buildServices({
    env: opts.flag === false ? {} : { PENUMBRA_ON_DEMAND_REVIEW: "1" },
    input: {},
    storageRoot: repo.repo,
    mainRepoDir: repo.repo,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    agentRegistry: (opts.seats ?? DEFAULT_REVIEW_SEATS).map((seat) => seat.name),
  });
  installReviewProject(services, repo.repo, opts);
  return { ...repo, services };
}

export interface ReviewAnswer {
  status: number;
  body: Record<string, unknown>;
}

export async function sendReview(
  fixture: ReviewFixture,
  body: Record<string, unknown>,
  opts: {
    key?: string | null;
    principal?: "worker" | "shared";
    headers?: Record<string, string>;
  } = {},
): Promise<ReviewAnswer> {
  const key = opts.key === undefined ? REVIEW_KEY : opts.key;
  const res = await reviewsCreateRoute(
    principalRequest("http://daemon.test/reviews", body, opts.principal ?? "shared", {
      ...(key === null ? {} : { "Idempotency-Key": key }),
      ...opts.headers,
    }),
    fixture.services,
  );
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    /* the plain 404 */
  }
  return { status: res.status, body: parsed as Record<string, unknown> };
}

export function bodyFor(
  fixture: ReviewRepo,
  target: ReviewTarget = { base: fixture.base, head: fixture.head },
): { implementer_handoff: string; target: ReviewTarget } {
  return { implementer_handoff: "implementation", target };
}

export function reviewHandoffs(fixture: ReviewFixture): unknown[] {
  return fixture.services.db
    .query("SELECT handoff_id FROM handoffs WHERE chain_task_type = 'review_adversarial'")
    .all();
}
