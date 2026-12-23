import { describe, expect, test } from "bun:test";

import {
  groupUnits,
  isBunTestFile,
  parseShardTimings,
  planLanes,
  type ShardPlan,
  testImportEdges,
} from "@src/worker/shard-pilot-plan.js";

const SCHEMA = "test/workload/schema.test.ts";
const ADOPT = "test/server/engine-adopt.test.ts";

function reader(sources: Record<string, string>): (path: string) => Promise<string | null> {
  return (path) => Promise.resolve(sources[path] ?? null);
}

function plan(outcome: ReturnType<typeof planLanes>): ShardPlan {
  if ("skip" in outcome) throw new Error(`unexpected skip ${outcome.skip}`);
  return outcome;
}

function laneFiles(outcome: ReturnType<typeof planLanes>): string[][] {
  return plan(outcome).lanes.map((lane) => lane.tasks.flatMap((task) => task.files));
}

function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe("isBunTestFile", () => {
  test.each([
    ["packages/a/test/x.test.ts", true],
    ["packages/a/test/x.spec.tsx", true],
    ["packages/a/test/x_test.mjs", true],
    ["packages/a/test/x.test.cts", true],
    ["packages/a/test/helpers.ts", false],
    ["packages/a/test/x.test.ts.snap", false],
    ["node_modules/pkg/x.test.ts", false],
    ["packages/a/node_modules/pkg/x.test.ts", false],
  ])("%s -> %p", (path, expected) => {
    expect(isBunTestFile(path)).toBe(expected);
  });
});

describe("testImportEdges and groupUnits", () => {
  test("a schema test importing an engine-adopt test is one unit", async () => {
    const files = [SCHEMA, ADOPT, "test/other.test.ts"];
    const edges = await testImportEdges(
      files,
      reader({
        [SCHEMA]: `import { describe } from "bun:test";\nimport "../server/engine-adopt.test.ts";\n`,
        [ADOPT]: `import { helper } from "./helper.js";\n`,
        "test/other.test.ts": "",
      }),
    );
    expect(edges).toEqual([[SCHEMA, ADOPT]]);
    expect(groupUnits(files, edges)).toEqual([["test/other.test.ts"], [ADOPT, SCHEMA]]);
  });

  test("resolves extensionless, index, export-from, require and dynamic import specifiers", async () => {
    const files = [
      "t/a.test.ts",
      "t/b.test.ts",
      "t/c/index.test.ts",
      "t/d.test.ts",
      "t/e.test.ts",
      "t/f.test.ts",
    ];
    const edges = await testImportEdges(
      files,
      reader({
        "t/a.test.ts": `import {\n  x,\n} from "./b.test";\n`,
        "t/b.test.ts": `export * from "./c/index.test.js";\n`,
        "t/d.test.ts": `const m = require("./e.test.ts");\n`,
        "t/e.test.ts": `await import('./f.test');\n`,
      }),
    );
    expect(edges).toEqual([
      ["t/a.test.ts", "t/b.test.ts"],
      ["t/b.test.ts", "t/c/index.test.ts"],
      ["t/d.test.ts", "t/e.test.ts"],
      ["t/e.test.ts", "t/f.test.ts"],
    ]);
  });

  test("transitive chains are grouped and non-test or package imports are ignored", async () => {
    const files = ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts", "t/d.test.ts"];
    const edges = await testImportEdges(
      files,
      reader({
        "t/a.test.ts": `import "./b.test.ts";\nimport { h } from "./helper";\n`,
        "t/b.test.ts": `import "./c.test.ts";\nimport x from "@pkg/d.test";\n`,
        "t/d.test.ts": `import "./missing.test.ts";\n`,
      }),
    );
    expect(groupUnits(files, edges)).toEqual([
      ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts"],
      ["t/d.test.ts"],
    ]);
  });
});

describe("planLanes", () => {
  const timings = { [SCHEMA]: 100, [ADOPT]: 100, "test/x.test.ts": 150 };

  test("keeps an importer with its importee even when LPT would split them", () => {
    const units = groupUnits([SCHEMA, ADOPT, "test/x.test.ts"], [[SCHEMA, ADOPT]]);
    const lanes = laneFiles(
      planLanes({ units, timingsMs: timings, lanes: 3, fallbackFileMs: 1000, cwdMode: "root" }),
    );
    expect(lanes).toEqual([[`./${ADOPT}`, `./${SCHEMA}`], ["./test/x.test.ts"]]);
  });

  test("assigns longest first with ties broken by path and lowest lane index", () => {
    const units = [["a.test.ts"], ["b.test.ts"], ["c.test.ts"], ["d.test.ts"]];
    const result = plan(
      planLanes({
        units,
        timingsMs: { "a.test.ts": 10, "b.test.ts": 30, "c.test.ts": 30, "d.test.ts": 20 },
        lanes: 2,
        fallbackFileMs: 1000,
        cwdMode: "root",
      }),
    );
    expect(result.lanes.map((lane) => lane.tasks[0]?.files)).toEqual([
      ["./b.test.ts", "./d.test.ts"],
      ["./a.test.ts", "./c.test.ts"],
    ]);
    expect(result.lanes.map((lane) => lane.estimatedMs)).toEqual([50, 40]);
    expect(result.lanes.map((lane) => lane.tasks[0]?.cwd)).toEqual([".", "."]);
  });

  test("identical inputs in any order produce identical plans", () => {
    const files = Array.from({ length: 40 }, (_, i) => `t/f${String(i).padStart(2, "0")}.test.ts`);
    const timingsMs = Object.fromEntries(files.map((f, i) => [f, (i * 37) % 11]));
    const baseline = planLanes({
      units: groupUnits(files, [["t/f01.test.ts", "t/f02.test.ts"]]),
      timingsMs,
      lanes: 3,
      fallbackFileMs: 5,
      cwdMode: "root",
    });
    for (const seed of [1, 2, 3]) {
      const units = groupUnits(shuffled(files, seed), [["t/f01.test.ts", "t/f02.test.ts"]]);
      expect(
        planLanes({
          units: shuffled(units, seed + 10),
          timingsMs,
          lanes: 3,
          fallbackFileMs: 5,
          cwdMode: "root",
        }),
      ).toEqual(baseline);
    }
  });

  test("files without timings use the median of known timings", () => {
    const result = plan(
      planLanes({
        units: [["a.test.ts"], ["b.test.ts"], ["c.test.ts"], ["u.test.ts"]],
        timingsMs: { "a.test.ts": 10, "b.test.ts": 30, "c.test.ts": 50, "zzz.test.ts": 999 },
        lanes: 1,
        fallbackFileMs: 1000,
        cwdMode: "root",
      }),
    );
    expect(result).toMatchObject({ timedFiles: 3, fallbackFiles: 1, fallbackMs: 30, groups: 4 });
    expect(result.lanes[0]?.estimatedMs).toBe(120);
  });

  test("without any known timing every file uses the fallback constant", () => {
    const result = plan(
      planLanes({
        units: [["a.test.ts"], ["b.test.ts"]],
        timingsMs: {},
        lanes: 2,
        fallbackFileMs: 1000,
        cwdMode: "root",
      }),
    );
    expect(result).toMatchObject({ timedFiles: 0, fallbackFiles: 2, fallbackMs: 1000 });
    expect(result.lanes.map((lane) => lane.estimatedMs)).toEqual([1000, 1000]);
  });

  test("more lanes than units yields only non-empty lanes", () => {
    const result = plan(
      planLanes({
        units: [["only.test.ts"]],
        timingsMs: {},
        lanes: 3,
        fallbackFileMs: 1000,
        cwdMode: "root",
      }),
    );
    expect(result.lanes).toHaveLength(1);
    expect(result.lanes[0]).toMatchObject({ index: 0, files: 1 });
    expect(result.lanes[0]?.tasks).toHaveLength(1);
  });

  test("an empty unit list yields no lanes", () => {
    expect(
      plan(planLanes({ units: [], timingsMs: {}, lanes: 3, fallbackFileMs: 1000, cwdMode: "root" }))
        .lanes,
    ).toEqual([]);
  });

  test("package mode splits a lane into sequential per-package tasks", () => {
    const result = plan(
      planLanes({
        units: [
          ["packages/b/test/1.test.ts"],
          ["packages/a/test/1.test.ts"],
          ["packages/a/test/2.test.ts"],
        ],
        timingsMs: {},
        lanes: 1,
        fallbackFileMs: 10,
        cwdMode: "package",
      }),
    );
    expect(result.lanes[0]?.tasks).toEqual([
      {
        lane: 0,
        index: 0,
        cwd: "packages/a",
        files: ["./test/1.test.ts", "./test/2.test.ts"],
        repoFiles: ["packages/a/test/1.test.ts", "packages/a/test/2.test.ts"],
        estimatedMs: 20,
      },
      {
        lane: 0,
        index: 1,
        cwd: "packages/b",
        files: ["./test/1.test.ts"],
        repoFiles: ["packages/b/test/1.test.ts"],
        estimatedMs: 10,
      },
    ]);
  });

  test("package mode refuses a unit spanning two packages", () => {
    expect(
      planLanes({
        units: [["packages/a/test/1.test.ts", "packages/b/test/1.test.ts"]],
        timingsMs: {},
        lanes: 2,
        fallbackFileMs: 10,
        cwdMode: "package",
      }),
    ).toMatchObject({ skip: "unsupported_scope" });
  });
});

describe("parseShardTimings", () => {
  test("converts seconds to milliseconds and strips a leading ./", () => {
    expect(parseShardTimings(`{"./a.test.ts": 1.5, "b.test.ts": 0}`)).toEqual({
      "a.test.ts": 1500,
      "b.test.ts": 0,
    });
  });

  test.each([
    ["not json", "{"],
    ["an array", "[1]"],
    ["a negative value", `{"a.test.ts": -1}`],
    ["a string value", `{"a.test.ts": "2"}`],
    ["null", "null"],
  ])("rejects %s", (_label, text) => {
    expect(parseShardTimings(text)).toBeNull();
  });
});
