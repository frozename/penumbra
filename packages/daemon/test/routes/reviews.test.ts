import {
  OnDemandReviewRefusalSchema,
  OnDemandReviewResponseSchema,
  REVIEW_REQUEST_EVENT,
  REVIEW_TARGET_EVENT,
} from "@penumbra/api-contract";
import { getLane } from "@penumbra/core";
import { afterEach, expect, test } from "bun:test";

import { createDaemonFetchHandler } from "@src/serve.js";

import {
  bodyFor,
  commitOn,
  DEFAULT_REVIEW_SEATS,
  git,
  IMPLEMENTER,
  REVIEW_KEY as KEY,
  sendReview as request,
  REVIEW_BRANCH,
  REVIEW_PROJECT,
  REVIEWER,
  type ReviewFixture,
  reviewHandoffs,
  type ReviewServicesOptions,
  seedImplementer,
  setupReviewServices,
} from "../helpers/review-request-fixture.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function setup(opts: ReviewServicesOptions = {}): ReviewFixture {
  return setupReviewServices(cleanup, opts);
}

function refusalCode(answer: { body: Record<string, unknown> }): string {
  return OnDemandReviewRefusalSchema.parse(answer.body).error.code;
}

test("the route answers 404 while PENUMBRA_ON_DEMAND_REVIEW is off", async () => {
  const fixture = setup({ flag: false });
  seedImplementer(fixture.services);
  const answer = await request(fixture, bodyFor(fixture));
  expect(answer.status).toBe(404);
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("the daemon serves POST /reviews behind operator bearer auth", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  const handler = createDaemonFetchHandler({ services: fixture.services, token: "operator-token" });
  const send = (bearer: string): Promise<Response> =>
    handler(
      new Request("http://x/reviews", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          "Idempotency-Key": KEY,
        },
        body: JSON.stringify({ implementer_handoff: "missing", target: bodyFor(fixture).target }),
      }),
    );
  expect((await send("wrong-token")).status).toBe(401);
  const answered = await send("operator-token");
  expect(answered.status).toBe(409);
  expect(OnDemandReviewRefusalSchema.parse(await answered.json()).error.code).toBe("not_eligible");
});

test("a worker credential is refused and starts nothing", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  const answer = await request(fixture, bodyFor(fixture), { principal: "worker" });
  expect(answer.status).toBe(403);
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("the Idempotency-Key is required and must be well formed", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  const missing = await request(fixture, bodyFor(fixture), { key: null });
  expect([missing.status, (missing.body.error as { code: string }).code]).toEqual([
    400,
    "idempotency_key_required",
  ]);
  const short = await request(fixture, bodyFor(fixture), { key: "short" });
  expect([short.status, (short.body.error as { code: string }).code]).toEqual([
    400,
    "invalid_idempotency_key",
  ]);
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("a body outside the request schema is a 400", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  const answer = await request(fixture, { ...bodyFor(fixture), content: "inline" });
  expect([answer.status, (answer.body.error as { code: string }).code]).toEqual([
    400,
    "validation_error",
  ]);
});

test("201 starts a read-only reviewer under the implementer, links the lane and records the target", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  const answer = await request(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  const body = OnDemandReviewResponseSchema.strict().parse(answer.body);
  expect(body).toMatchObject({ lane_id: "lane-impl", reviewer_agent: REVIEWER });
  expect(getLane(services.db, "lane-impl")).toMatchObject({
    gate_status: "open",
    reviewer_handoff: body.reviewer_handoff,
  });
  const reviewer = services.handoffReader.get(body.reviewer_handoff);
  expect(reviewer).toMatchObject({
    status: "approved",
    to_agent: REVIEWER,
    parent_handoff_id: "implementation",
    chain_task_type: "review_adversarial",
    permission_profile: "review_readonly",
    resolved_by: "post-implementation-review",
    conversation_id: body.conversation_id,
    project_id: REVIEW_PROJECT,
  });
  expect(reviewer?.message).toContain("+new implementation");
  const events = services.dispatchEventLog
    .listByHandoff(body.reviewer_handoff)
    .filter((e) => e.kind === REVIEW_TARGET_EVENT || e.kind === REVIEW_REQUEST_EVENT)
    .map((e) => [e.kind, e.source, JSON.parse(e.meta_json ?? "null") as unknown]);
  expect(events).toEqual([
    [REVIEW_TARGET_EVENT, "daemon", { base: fixture.base, head: fixture.head }],
    [REVIEW_REQUEST_EVENT, "daemon", { lane_id: "lane-impl", reviewer_agent: REVIEWER }],
  ]);
});

test("the same key and body replay the answer as 200; a different body is refused", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  const first = await request(fixture, bodyFor(fixture));
  expect(first.status).toBe(201);
  const replay = await request(fixture, bodyFor(fixture));
  expect(replay).toEqual({ status: 200, body: { ...first.body, idempotent: true } });
  const other = await request(fixture, { ...bodyFor(fixture), isolation_requirement: "none" });
  expect([other.status, (other.body.error as { code: string }).code]).toEqual([
    409,
    "idempotency_key_reuse",
  ]);
  // A lost stored answer is rebuilt from the linked lane.
  services.db.run("UPDATE handoffs SET idempotency_response_json = NULL");
  expect(await request(fixture, bodyFor(fixture))).toEqual(replay);
  expect(reviewHandoffs(fixture)).toHaveLength(1);
});

// Check order, step 1.
test("an implementer handoff that is missing, not completed or not a worktree implement_small is not eligible", async () => {
  for (const seed of [null, { status: "failed" }, { taskType: "debug_diagnose" }] as const) {
    const fixture = setup();
    if (seed !== null) seedImplementer(fixture.services, seed);
    const answer = await request(fixture, bodyFor(fixture));
    expect([answer.status, refusalCode(answer)]).toEqual([409, "not_eligible"]);
  }
});

// Step 2 runs before step 3: an existing review is never reported as lane_closed.
test("an implementer with a review_adversarial child is not eligible, even once its lane closed", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  services.db.run(
    `INSERT INTO handoffs (handoff_id, ts, project_id, conversation_id, from_agent, to_agent, message,
       status, chain_task_type, use_worktree, parent_handoff_id)
       VALUES ('earlier-review', ?, ?, 'review-conversation', 'user', ?, 'review', 'completed',
         'review_adversarial', 0, 'implementation')`,
    [services.clock().toISOString(), REVIEW_PROJECT, REVIEWER],
  );
  services.db.run(
    "UPDATE lane_ledger SET gate_status = 'review_debt', ts_closed = ? WHERE lane_id = 'lane-impl'",
    [services.clock().toISOString()],
  );
  const answer = await request(fixture, bodyFor(fixture));
  expect([answer.status, refusalCode(answer)]).toEqual([409, "not_eligible"]);
});

// Step 3.
test("a lane closed with no reviewer answers lane_closed with its gate", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  services.db.run(
    "UPDATE lane_ledger SET gate_status = 'review_debt', ts_closed = ? WHERE lane_id = 'lane-impl'",
    [services.clock().toISOString()],
  );
  const answer = await request(fixture, bodyFor(fixture));
  expect(answer.status).toBe(409);
  expect(OnDemandReviewRefusalSchema.parse(answer.body).error).toMatchObject({
    code: "lane_closed",
    detail: { lane_id: "lane-impl", gate_status: "review_debt" },
  });
});

// Step 4.
test("no open STANDARD lane without a reviewer is not eligible", async () => {
  for (const seed of [{ lane: false }, { taskClass: "TRIVIAL" }] as const) {
    const fixture = setup();
    seedImplementer(fixture.services, seed);
    const answer = await request(fixture, bodyFor(fixture));
    expect([answer.status, refusalCode(answer)]).toEqual([409, "not_eligible"]);
  }
});

// Step 5.
test("a lineage with two closed lane rounds answers round_limit", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  for (const round of ["round-1", "round-2"]) {
    seedImplementer(services, { handoffId: round, laneId: `lane-${round}` });
    services.db.run("UPDATE handoffs SET root_handoff_id = 'implementation' WHERE handoff_id = ?", [
      round,
    ]);
    services.db.run(
      "UPDATE lane_ledger SET gate_status = 'failed', ts_closed = ?, reviewer_handoff = ? WHERE lane_id = ?",
      [services.clock().toISOString(), `${round}-reviewer`, `lane-${round}`],
    );
  }
  const answer = await request(fixture, bodyFor(fixture));
  expect([answer.status, refusalCode(answer)]).toEqual([409, "round_limit"]);
});

// Step 6.
test("a branch no longer at target.head answers target_moved", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  commitOn(fixture.repo, REVIEW_BRANCH, "later change\n");
  const answer = await request(fixture, bodyFor(fixture));
  expect([answer.status, refusalCode(answer)]).toEqual([409, "target_moved"]);
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("an attested head other than target.head answers target_moved", async () => {
  const fixture = setup({ configuredReviewer: REVIEWER });
  seedImplementer(fixture.services, { evidence: { base: fixture.base, head: fixture.head } });
  const later = commitOn(fixture.repo, REVIEW_BRANCH, "later change\n");
  const answer = await request(fixture, bodyFor(fixture, { base: fixture.base, head: later }));
  expect([answer.status, refusalCode(answer)]).toEqual([409, "target_moved"]);
});

// Relaxed: the attested base is the dispatch baseline, not the merge base.
test("an attested base other than target.base is admitted when the heads match", async () => {
  const fixture = setup({ configuredReviewer: REVIEWER });
  const older = fixture.base;
  const dispatchBase = commitOn(fixture.repo, "main", "base moved\n");
  git(fixture.repo, "branch", "-f", REVIEW_BRANCH, dispatchBase);
  const head = commitOn(fixture.repo, REVIEW_BRANCH, "implementation on the new base\n");
  seedImplementer(fixture.services, { evidence: { base: dispatchBase, head } });
  const answer = await request(fixture, bodyFor(fixture, { base: older, head }));
  expect(answer.status).toBe(201);
});

// Step 7.
test("a base off the dispatch ref, not an ancestor of the head, or an empty diff is not eligible", async () => {
  const unreachable = setup();
  seedImplementer(unreachable.services);
  const second = commitOn(unreachable.repo, REVIEW_BRANCH, "second step\n");
  const offRef = await request(
    unreachable,
    bodyFor(unreachable, { base: unreachable.head, head: second }),
  );
  expect([offRef.status, refusalCode(offRef)]).toEqual([409, "not_eligible"]);

  const diverged = setup();
  seedImplementer(diverged.services);
  const mainOnly = commitOn(diverged.repo, "main", "main moved on\n");
  const notAncestor = await request(
    diverged,
    bodyFor(diverged, { base: mainOnly, head: diverged.head }),
  );
  expect([notAncestor.status, refusalCode(notAncestor)]).toEqual([409, "not_eligible"]);

  const empty = setup();
  seedImplementer(empty.services);
  const same = await request(empty, bodyFor(empty, { base: empty.head, head: empty.head }));
  expect([same.status, refusalCode(same)]).toEqual([409, "not_eligible"]);
});

// Step 8.
test("an active post-implementation review of the project answers review_active", async () => {
  const fixture = setup();
  const { services } = fixture;
  seedImplementer(services);
  seedImplementer(services, { handoffId: "other-implementation", laneId: "lane-other" });
  services.db.run(
    `INSERT INTO handoffs (handoff_id, ts, project_id, conversation_id, from_agent, to_agent, message,
       status, chain_task_type, use_worktree, parent_handoff_id, resolved_by)
       VALUES ('running-review', ?, ?, 'running-conversation', 'user', ?, 'review', 'dispatched',
         'review_adversarial', 0, 'other-implementation', 'post-implementation-review')`,
    [services.clock().toISOString(), REVIEW_PROJECT, REVIEWER],
  );
  services.db.run(
    "UPDATE lane_ledger SET reviewer_handoff = 'running-review' WHERE lane_id = 'lane-other'",
  );
  const answer = await request(fixture, bodyFor(fixture));
  expect([answer.status, refusalCode(answer)]).toEqual([409, "review_active"]);
});

// Step 9.
test("no reviewer seat that is independent and not paid answers no_independent_reviewer", async () => {
  for (const opts of [
    {
      seats: [
        {
          name: IMPLEMENTER,
          roles: ["executor", "reviewer"],
          adapter: "openai-compat-http",
          pricing_mode: "subscription" as const,
        },
      ],
    },
    { seats: [{ name: "paid-reviewer", roles: ["reviewer"], adapter: "openai-compat-http" }] },
    {
      seats: [
        {
          name: "unenforcing-reviewer",
          roles: ["reviewer"],
          adapter: "claude-cli",
          pricing_mode: "subscription" as const,
        },
      ],
    },
    { configuredReviewer: IMPLEMENTER },
    { configuredReviewer: "absent-seat" },
  ]) {
    const fixture = setup(opts);
    seedImplementer(fixture.services);
    const answer = await request(fixture, bodyFor(fixture));
    expect([answer.status, refusalCode(answer)]).toEqual([409, "no_independent_reviewer"]);
  }
});

test("the configured reviewer is chosen when set, else the first unpaid independent reviewer", async () => {
  const seats = [
    { name: IMPLEMENTER, roles: ["executor"], adapter: "claude-cli" },
    { name: "paid-reviewer", roles: ["reviewer"], adapter: "openai-compat-http" },
    ...DEFAULT_REVIEW_SEATS.slice(1),
    {
      name: "second-reviewer",
      roles: ["reviewer"],
      adapter: "openai-compat-http",
      pricing_mode: "subscription" as const,
    },
  ];
  const routed = setup({ seats });
  seedImplementer(routed.services);
  expect((await request(routed, bodyFor(routed))).body.reviewer_agent).toBe(REVIEWER);

  const configured = setup({ seats, configuredReviewer: "paid-reviewer" });
  seedImplementer(configured.services);
  expect((await request(configured, bodyFor(configured))).body.reviewer_agent).toBe(
    "paid-reviewer",
  );
});

// Relaxed: the sweeper's 2 h lookback bounds its scan, not a named handoff.
test("an implementer that ended hours ago is admitted while its lane is open", async () => {
  const fixture = setup();
  const hoursAgo = new Date(fixture.services.clock().getTime() - 5 * 60 * 60_000).toISOString();
  seedImplementer(fixture.services, { resolvedAt: hoursAgo });
  expect((await request(fixture, bodyFor(fixture))).status).toBe(201);
});

// Relaxed: the link admits the reviewer the request chose, not only the configured one.
test("a project without a configured reviewer gets its lane linked to the chosen seat", async () => {
  const fixture = setup();
  seedImplementer(fixture.services);
  const answer = await request(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  expect(getLane(fixture.services.db, "lane-impl")?.reviewer_handoff).toBe(
    answer.body.reviewer_handoff as string,
  );
});
