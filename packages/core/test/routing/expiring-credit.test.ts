import {
  type PreferExpiringCreditConfig,
  PreferExpiringCreditConfigSchema,
} from "@penumbra/config";
import { describe, expect, test } from "bun:test";

import {
  annotateExpiringCredit,
  type CreditSeatFacts,
  CreditStatusSnapshotSchema,
  evaluateExpiringCredit,
  expiringCreditBiases,
  expiringCreditBoosts,
  unknownCreditPools,
} from "@src/routing/expiring-credit.js";
import { type RoutingDecision, RoutingDecisionSchema } from "@src/routing/schemas.js";
import { profileTaskDeterministic } from "@src/routing/task-profile.js";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const CUTOFF = "2026-12-26T23:00:00.000Z";
const EXPIRES = "2026-12-27T00:00:00.000Z";

const toolFree = { fsReadTextFile: false, fsWriteTextFile: false, terminal: false };

const SEATS: CreditSeatFacts[] = [
  {
    name: "included-review-a",
    roles: ["reviewer"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    options: toolFree,
  },
  {
    name: "included-plan-a",
    roles: ["planner"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    options: toolFree,
  },
  {
    name: "included-exec-a",
    roles: ["executor"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    options: toolFree,
  },
  {
    name: "included-agent-a",
    roles: ["included-agent", "executor"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    options: { fsReadTextFile: true, fsWriteTextFile: true },
  },
  { name: "paid-review", roles: ["reviewer"], adapter: "stdio-acp", pricing_mode: "api" },
  {
    name: "http-exec",
    roles: ["executor"],
    adapter: "openai-compat-http",
    pricing_mode: "subscription",
    options: { fsWriteTextFile: true },
  },
];

function config(overrides: Record<string, unknown> = {}): PreferExpiringCreditConfig {
  return PreferExpiringCreditConfigSchema.parse({
    mode: "capable_roles",
    status_path: "/absolute/path/to/included-credit-status.json",
    pools: {
      "review-a": ["included-review-a", "included-plan-a", "included-exec-a"],
      "agent-a": ["included-agent-a"],
    },
    ...overrides,
  });
}

type PoolOverrides = Partial<{
  pool_id: string;
  available: boolean;
  usable_nanos: string;
  held_nanos: string;
  expires_at: string;
  admission_cutoff_at: string;
  burn_rate_nanos_per_day: string;
}>;

function pool(overrides: PoolOverrides = {}): Record<string, unknown> {
  return {
    pool_id: "review-a",
    available: true,
    usable_nanos: "4000000000",
    held_nanos: "0",
    expires_at: EXPIRES,
    admission_cutoff_at: CUTOFF,
    ...overrides,
  };
}

function status(
  pools: Record<string, unknown>[] = [pool(), pool({ pool_id: "agent-a" })],
  observedAt = "2026-12-20T11:59:00.000Z",
): Record<string, unknown> {
  return { schema_version: 1, observed_at: observedAt, pools };
}

function evaluate(
  raw: unknown,
  opts: { now?: Date; config?: PreferExpiringCreditConfig } = {},
): ReturnType<typeof evaluateExpiringCredit> {
  return evaluateExpiringCredit({
    config: opts.config ?? config(),
    status: raw,
    seats: SEATS,
    now: opts.now ?? NOW,
  });
}

function reviewA(view: ReturnType<typeof evaluateExpiringCredit>): (typeof view.pools)[number] {
  const found = view.pools.find((entry) => entry.pool_id === "review-a");
  if (found === undefined) throw new Error("review-a pool missing");
  return found;
}

const ALL_CANDIDATES = SEATS.map((seat) => seat.name);

describe("evaluateExpiringCredit", () => {
  test("mode off reports no pools and boosts nothing", () => {
    const view = evaluate(status(), { config: PreferExpiringCreditConfigSchema.parse({}) });
    expect(view).toEqual({
      policy: "prefer_expiring_credit",
      mode: "off",
      active: false,
      evaluated_at: NOW.toISOString(),
      max_boost: 2,
      status: null,
      pools: [],
      hand_set_boosts: [],
    });
    expect(
      expiringCreditBoosts(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([]);
  });

  test("an absent config is treated as off", () => {
    const view = evaluateExpiringCredit({
      config: undefined,
      status: status(),
      seats: SEATS,
      now: NOW,
    });
    expect(view.mode).toBe("off");
    expect(view.pools).toEqual([]);
  });

  test("a fresh pool without a reported burn rate gets the capped boost until the cutoff", () => {
    const view = evaluate(status());
    expect(view.active).toBe(true);
    expect(view.status).toEqual({
      state: "fresh",
      observed_at: "2026-12-20T11:59:00.000Z",
      age_seconds: 60,
      max_age_seconds: 300,
    });
    expect(reviewA(view)).toEqual({
      pool_id: "review-a",
      reason: "expiring_credit",
      boost: 2,
      until: CUTOFF,
      usable_nanos: "4000000000",
      held_nanos: "0",
      expires_at: EXPIRES,
      admission_cutoff: CUTOFF,
      burn_rate_nanos_per_day: null,
      projected_unspent_nanos: "4000000000",
      basis: "no_burn_rate_reported",
      eligible_roles: ["planner", "reviewer"],
      seats: [
        { agent: "included-review-a", eligible_roles: ["reviewer"], excluded_reason: null },
        { agent: "included-plan-a", eligible_roles: ["planner"], excluded_reason: null },
        { agent: "included-exec-a", eligible_roles: [], excluded_reason: "no_capable_role" },
      ],
    });
  });

  test("the boost scales with the projected unspent share and the reported burn rate", () => {
    // 155 h to the cutoff at 0.3e9 per day burns 1.9375e9 of 4e9: 51.56 % projected unspent.
    const view = evaluate(status([pool({ burn_rate_nanos_per_day: "300000000" })]));
    const entry = reviewA(view);
    expect(entry.projected_unspent_nanos).toBe("2062500000");
    expect(entry.basis).toBe("reported_burn_rate");
    expect(entry.burn_rate_nanos_per_day).toBe("300000000");
    expect(entry.boost).toBe(1.5156);
  });

  test("the boost never exceeds the configured cap", () => {
    const view = evaluate(status(), { config: config({ max_boost: 1.25 }) });
    expect(reviewA(view).boost).toBe(1.25);
    expect(view.max_boost).toBe(1.25);
  });

  test("a burn rate that spends the pool before the cutoff gives no boost", () => {
    const view = evaluate(status([pool({ burn_rate_nanos_per_day: "1000000000" })]));
    expect(reviewA(view)).toMatchObject({
      reason: "no_projected_unspent",
      boost: 1,
      until: null,
      projected_unspent_nanos: "0",
    });
  });

  test("the boost is zero at and after the admission cutoff", () => {
    const justBefore = new Date(Date.parse(CUTOFF) - 1);
    const before = evaluate(
      status(undefined, new Date(justBefore.getTime() - 1000).toISOString()),
      {
        now: justBefore,
      },
    );
    expect(reviewA(before)).toMatchObject({ reason: "expiring_credit", until: CUTOFF });
    expect(reviewA(before).boost).toBeGreaterThan(1);

    for (const now of [new Date(CUTOFF), new Date("2026-12-26T23:30:00.000Z")]) {
      const raw = status(undefined, new Date(now.getTime() - 1000).toISOString());
      const view = evaluate(raw, { now });
      expect(reviewA(view)).toMatchObject({
        reason: "past_admission_cutoff",
        boost: 1,
        until: null,
      });
      expect(view.active).toBe(false);
      expect(
        expiringCreditBoosts(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
      ).toEqual([]);
    }
  });

  test("a cutoff reported after the expiry is clamped to the expiry", () => {
    const view = evaluate(status([pool({ admission_cutoff_at: "2026-12-28T00:00:00.000Z" })]));
    expect(reviewA(view).admission_cutoff).toBe(EXPIRES);
    expect(reviewA(view).until).toBe(EXPIRES);
  });

  test("a held pool gets no boost, so work never queues behind a hold", () => {
    const view = evaluate(status([pool({ held_nanos: "1" })]));
    expect(reviewA(view)).toMatchObject({ reason: "pool_held", boost: 1, until: null });
  });

  test("an attempt in flight reads as a hold, not as an outage or an empty pool", () => {
    // The gateway reports a pool with an active attempt as unavailable with zero usable.
    const view = evaluate(
      status([pool({ available: false, usable_nanos: "0", held_nanos: "250000000" })]),
    );
    expect(reviewA(view)).toMatchObject({ reason: "pool_held", boost: 1, until: null });
  });

  test("an unavailable pool gets no boost", () => {
    const view = evaluate(status([pool({ available: false })]));
    expect(reviewA(view)).toMatchObject({ reason: "pool_unavailable", boost: 1 });
  });

  test("a pool with no usable balance gets no boost", () => {
    const view = evaluate(status([pool({ usable_nanos: "0" })]));
    expect(reviewA(view)).toMatchObject({ reason: "no_usable_balance", boost: 1 });
  });

  test("stale, missing, invalid or future-dated status gives credit_status_unknown and no boost", () => {
    const cases: [unknown, "stale" | "missing" | "invalid" | "future_dated"][] = [
      [status(undefined, "2026-12-20T11:54:59.000Z"), "stale"],
      [undefined, "missing"],
      [{ schema_version: 2, observed_at: NOW.toISOString(), pools: [] }, "invalid"],
      [status(undefined, "2026-12-20T12:02:00.000Z"), "future_dated"],
    ];
    for (const [raw, state] of cases) {
      const view = evaluate(raw);
      expect(view.status?.state).toBe(state);
      expect(view.active).toBe(false);
      for (const entry of view.pools) {
        expect(entry).toMatchObject({
          reason: "credit_status_unknown",
          boost: 1,
          until: null,
          usable_nanos: null,
        });
      }
      expect(
        expiringCreditBoosts(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
      ).toEqual([]);
    }
  });

  test("a configured pool missing from a fresh snapshot is unknown", () => {
    const view = evaluate(status([pool({ pool_id: "agent-a" })]));
    expect(reviewA(view).reason).toBe("credit_status_unknown");
  });

  test("reports hand-set agent boost biases that target a pool seat", () => {
    const bias = {
      scope: "agent" as const,
      mode: "boost" as const,
      weight: 2,
      reason: "included credit",
      created_at: "2026-12-01T00:00:00.000Z",
      expires_at: "2026-12-31T00:00:00.000Z",
    };
    const view = evaluateExpiringCredit({
      config: config(),
      status: status(),
      seats: SEATS,
      now: NOW,
      biases: [
        { ...bias, bias_id: "b-review", value: "included-review-a" },
        { ...bias, bias_id: "b-alpha", value: "alpha" },
        { ...bias, bias_id: "b-provider", scope: "provider", value: "included-review-a" },
        { ...bias, bias_id: "b-divert", value: "included-plan-a", mode: "divert", weight: 0.5 },
        { ...bias, bias_id: "b-agent", value: "included-agent-a", weight: null },
      ],
    });
    expect(view.hand_set_boosts).toEqual([
      {
        bias_id: "b-review",
        agent: "included-review-a",
        pool_id: "review-a",
        weight: 2,
        expires_at: "2026-12-31T00:00:00.000Z",
      },
      {
        bias_id: "b-agent",
        agent: "included-agent-a",
        pool_id: "agent-a",
        weight: null,
        expires_at: "2026-12-31T00:00:00.000Z",
      },
    ]);
  });

  test("seat eligibility excludes unknown and paid seats", () => {
    const view = evaluate(status(), {
      config: config({ pools: { "review-a": ["paid-review", "no-such-seat"] } }),
    });
    expect(reviewA(view).seats).toEqual([
      { agent: "paid-review", eligible_roles: [], excluded_reason: "paid_seat" },
      { agent: "no-such-seat", eligible_roles: [], excluded_reason: "unknown_seat" },
    ]);
    expect(reviewA(view).eligible_roles).toEqual([]);
    expect(view.active).toBe(false);
  });

  test("a file-writing seat keeps its editing roles; a text-only adapter never does", () => {
    const view = evaluate(status(), {
      config: config({ pools: { "agent-a": ["included-agent-a", "http-exec"] } }),
    });
    const entry = view.pools[0];
    expect(entry?.seats).toEqual([
      {
        agent: "included-agent-a",
        eligible_roles: ["executor", "included-agent"],
        excluded_reason: null,
      },
      { agent: "http-exec", eligible_roles: [], excluded_reason: "no_capable_role" },
    ]);
  });
});

describe("expiringCreditBoosts", () => {
  const view = evaluate(status());

  test("boosts only the pool seats that hold the role", () => {
    expect(
      expiringCreditBoosts(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([{ agent: "included-review-a", pool_id: "review-a", boost: 2, until: CUTOFF }]);
    expect(
      expiringCreditBoosts(view, SEATS, { role: "planner", candidates: ALL_CANDIDATES }),
    ).toEqual([{ agent: "included-plan-a", pool_id: "review-a", boost: 2, until: CUTOFF }]);
  });

  test("a tool-free seat is never boosted for a role or task that edits files", () => {
    expect(
      expiringCreditBoosts(view, SEATS, { role: "executor", candidates: ALL_CANDIDATES }),
    ).toEqual([{ agent: "included-agent-a", pool_id: "agent-a", boost: 2, until: CUTOFF }]);
    expect(
      expiringCreditBoosts(view, SEATS, {
        role: "reviewer",
        taskType: "implement_small",
        candidates: ALL_CANDIDATES,
      }),
    ).toEqual([]);
  });

  test("docs_mechanical counts as editing work, so a tool-free seat is not boosted for it", () => {
    expect(
      expiringCreditBoosts(view, SEATS, {
        role: "planner",
        taskType: "docs_mechanical",
        candidates: ALL_CANDIDATES,
      }),
    ).toEqual([]);
    expect(
      expiringCreditBoosts(view, SEATS, {
        role: "executor",
        taskType: "docs_mechanical",
        candidates: ALL_CANDIDATES,
      }),
    ).toEqual([{ agent: "included-agent-a", pool_id: "agent-a", boost: 2, until: CUTOFF }]);
  });

  test("never boosts a seat outside the route's candidates", () => {
    expect(
      expiringCreditBoosts(view, SEATS, { role: "reviewer", candidates: ["paid-review"] }),
    ).toEqual([]);
  });

  test("never boosts a paid seat even when it holds the role", () => {
    const paidView = evaluate(status(), {
      config: config({ pools: { "review-a": ["paid-review"] } }),
    });
    expect(
      expiringCreditBoosts(paidView, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([]);
  });

  test("boosts become TTL'd agent boost biases that expire at the cutoff", () => {
    const boosts = expiringCreditBoosts(view, SEATS, {
      role: "reviewer",
      candidates: ALL_CANDIDATES,
    });
    expect(expiringCreditBiases(boosts, NOW)).toEqual([
      {
        bias_id: "expiring_credit:review-a:included-review-a",
        scope: "agent",
        value: "included-review-a",
        mode: "boost",
        weight: 2,
        reason: "expiring_credit",
        created_at: NOW.toISOString(),
        expires_at: CUTOFF,
      },
    ]);
  });
});

describe("unknownCreditPools", () => {
  test("names only unknown pools holding a seat this route could have boosted", () => {
    const view = evaluate(status(undefined, "2026-12-20T10:00:00.000Z"));
    expect(
      unknownCreditPools(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([{ pool_id: "review-a", cause: "stale" }]);
    expect(
      unknownCreditPools(view, SEATS, { role: "executor", candidates: ALL_CANDIDATES }),
    ).toEqual([{ pool_id: "agent-a", cause: "stale" }]);
    expect(unknownCreditPools(view, SEATS, { role: "reviewer", candidates: ["alpha"] })).toEqual(
      [],
    );
    expect(
      unknownCreditPools(view, SEATS, {
        role: "planner",
        taskType: "implement_small",
        candidates: ALL_CANDIDATES,
      }),
    ).toEqual([]);
  });

  test("a pool missing from a fresh snapshot reads as pool_not_reported", () => {
    const view = evaluate(status([pool({ pool_id: "agent-a" })]));
    expect(
      unknownCreditPools(view, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([{ pool_id: "review-a", cause: "pool_not_reported" }]);
  });

  test("a missing snapshot reads as missing, and the policy off reports nothing", () => {
    expect(
      unknownCreditPools(evaluate(undefined), SEATS, {
        role: "reviewer",
        candidates: ALL_CANDIDATES,
      }),
    ).toEqual([{ pool_id: "review-a", cause: "missing" }]);
    const off = evaluate(undefined, { config: PreferExpiringCreditConfigSchema.parse({}) });
    expect(
      unknownCreditPools(off, SEATS, { role: "reviewer", candidates: ALL_CANDIDATES }),
    ).toEqual([]);
  });
});

function decision(selected: string): RoutingDecision {
  return RoutingDecisionSchema.parse({
    selected: { agent: selected, provider: "llamactl", routeId: `llamactl:${selected}` },
    taskProfile: profileTaskDeterministic("review this", "reviewer", {
      taskType: "review_adversarial",
    }),
    score: 0.5,
    confidence: 0.5,
    alternatives: [
      { routeId: "anthropic:alpha", score: 0.4, excluded: false, reasons: ["Scored."] },
      { routeId: "llamactl:included-plan-a", excluded: true, reasons: ["denied_by_config"] },
    ],
    factors: [{ name: "router_mode", rawValue: "auto", source: "config" }],
    fallbackChain: [],
    dataFreshness: {},
    explanation: ["Selected."],
    routerSchemaVersion: "1",
  });
}

describe("annotateExpiringCredit", () => {
  test("records reason expiring_credit on the decision for a boosted seat", () => {
    const view = evaluate(status());
    const boosts = expiringCreditBoosts(view, SEATS, {
      role: "reviewer",
      candidates: ALL_CANDIDATES,
    });
    const annotated = annotateExpiringCredit(decision("included-review-a"), {
      boosts,
      withheld: [],
      unknown: [],
    });
    expect(RoutingDecisionSchema.parse(annotated)).toEqual(annotated);
    expect(annotated.factors).toContainEqual({
      name: "included-review-a.expiring_credit",
      rawValue: 2,
      contribution: 1,
      source: "harness",
    });
    expect(annotated.explanation.at(-1)).toBe(
      `Selected seat included-review-a: expiring_credit pool review-a boost 2 until ${CUTOFF}.`,
    );
    expect(annotated.alternatives).toEqual(decision("included-review-a").alternatives);
  });

  test("annotates a boosted alternative and leaves excluded ones alone", () => {
    const boosts = [
      { agent: "alpha", pool_id: "review-a", boost: 2, until: CUTOFF },
      { agent: "included-plan-a", pool_id: "review-a", boost: 2, until: CUTOFF },
    ];
    const annotated = annotateExpiringCredit(decision("beta"), {
      boosts,
      withheld: [],
      unknown: [],
    });
    expect(annotated.alternatives[0]?.reasons).toEqual([
      "Scored.",
      `expiring_credit: pool review-a boost 2 until ${CUTOFF}`,
    ]);
    expect(annotated.alternatives[1]?.reasons).toEqual(["denied_by_config"]);
  });

  test("records credit_status_unknown with its cause for the route's unknown pools", () => {
    const annotated = annotateExpiringCredit(decision("alpha"), {
      boosts: [],
      withheld: [],
      unknown: [
        { pool_id: "review-a", cause: "stale" },
        { pool_id: "agent-a", cause: "stale" },
      ],
    });
    expect(annotated.factors).toContainEqual({
      name: "credit_status_unknown",
      rawValue: "stale: review-a,agent-a",
      source: "harness",
    });
    const notReported = annotateExpiringCredit(decision("alpha"), {
      boosts: [],
      withheld: [],
      unknown: [{ pool_id: "review-a", cause: "pool_not_reported" }],
    });
    expect(notReported.factors).toContainEqual({
      name: "credit_status_unknown",
      rawValue: "pool_not_reported: review-a",
      source: "harness",
    });
  });

  test("records a boost withheld for a seat with no free slot", () => {
    const reason = "capacity_group included-a 1/1 in flight or queued";
    const annotated = annotateExpiringCredit(decision("beta"), {
      boosts: [],
      withheld: [{ agent: "alpha", pool_id: "review-a", reason }],
      unknown: [],
    });
    expect(RoutingDecisionSchema.parse(annotated)).toEqual(annotated);
    expect(annotated.factors).toContainEqual({
      name: "alpha.expiring_credit_withheld",
      rawValue: `pool review-a: ${reason}`,
      source: "harness",
    });
    expect(annotated.alternatives[0]?.reasons).toEqual([
      "Scored.",
      `expiring_credit_withheld: pool review-a: ${reason}`,
    ]);
  });

  test("leaves the decision untouched when there is nothing to record", () => {
    const original = decision("alpha");
    expect(annotateExpiringCredit(original, { boosts: [], withheld: [], unknown: [] })).toBe(
      original,
    );
  });
});

describe("CreditStatusSnapshotSchema", () => {
  test("rejects duplicate pools, unknown keys and fractional amounts", () => {
    expect(CreditStatusSnapshotSchema.safeParse(status([pool(), pool()])).success).toBe(false);
    expect(CreditStatusSnapshotSchema.safeParse({ ...status(), total_nanos: "1" }).success).toBe(
      false,
    );
    expect(
      CreditStatusSnapshotSchema.safeParse(status([pool({ usable_nanos: "1.5" })])).success,
    ).toBe(false);
  });
});
