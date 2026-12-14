import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type CorrectionPush,
  CorrectionRefusal,
  inspectCorrection,
  publishCorrection,
} from "@src/commands/delivery-correction-github.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const failure = (name: string): object => ({ name, status: "COMPLETED", conclusion: "FAILURE" });
const success = (name: string): object => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
const skipped = (name: string): object => ({ name, status: "COMPLETED", conclusion: "SKIPPED" });

interface Fixture {
  git: (...args: string[]) => string;
  run: (file: "git" | "gh", args: string[]) => string;
  input: CorrectionPush;
  pr: {
    url: string;
    number: number;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    isCrossRepository: boolean;
    isDraft: boolean;
    author: { login: string };
    state: string;
    statusCheckRollup: object[];
  };
  state: { list: object[]; pushes: string[][]; creates: number; race: boolean; lag: boolean };
  other: string;
  remoteHead: () => string;
  move: (sha: string) => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "correction-"));
  dirs.push(root);
  const cwd = join(root, "source");
  const upstream = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        HOME: root,
        PATH: "/usr/bin:/bin",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
    });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  };
  git("init", "-b", "main");
  git("init", "--bare", upstream);
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("push", upstream, "HEAD:refs/heads/main");
  const repo = "fixture/demo";
  git("remote", "add", "origin", "https://github.com/" + repo + ".git");
  writeFileSync(join(cwd, "candidate.ts"), "export const value = 1;");
  git("add", "candidate.ts");
  git("commit", "-m", "verified");
  const failed = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "candidate.ts"), "export const value = 2;");
  git("commit", "-am", "fix: correct scoped change for failing required check");
  const child = git("rev-parse", "HEAD");
  const branch = "feat/scoped-" + "a".repeat(32);
  git("push", upstream, failed + ":refs/heads/" + branch);
  const other = git("commit-tree", child + "^{tree}", "-p", failed, "-m", "other");
  const pr = {
    url: "https://github.com/fixture/demo/pull/11",
    number: 11,
    headRefName: branch,
    headRefOid: failed,
    baseRefName: "main",
    isCrossRepository: false,
    isDraft: true,
    author: { login: "tester" },
    state: "OPEN",
    statusCheckRollup: [failure("unit"), success("lint")] as object[],
  };
  const state = {
    list: [{ number: 11, url: pr.url }] as object[],
    pushes: [] as string[][],
    creates: 0,
    race: false,
    lag: false,
  };
  const canonical = "https://github.com/" + repo + ".git";
  const gitRun = (args: string[]): string => {
    if (!(args.includes("push") || args.includes("ls-remote")) || args.includes("--get-url"))
      return git(...args);
    expect(args).toContain(canonical);
    const mapped = args.map((arg) => (arg === canonical ? upstream : arg));
    if (!args.includes("push")) return git(...mapped);
    state.pushes.push(args);
    if (state.race) git("push", "--force", upstream, other + ":refs/heads/" + branch);
    const out = git(...mapped);
    if (!state.lag) pr.headRefOid = git("rev-parse", args[args.length - 1]!.split(":")[0]!);
    return out;
  };
  const ghRun = (args: string[]): string => {
    if (args[0] === "api") return "tester";
    if (args[0] === "repo")
      return JSON.stringify({
        nameWithOwner: repo,
        defaultBranchRef: { name: "main" },
        viewerPermission: "WRITE",
      });
    expect(args).toContain("github.com/" + repo);
    if (args[1] === "view") {
      expect(args[2]).toBe("11");
      expect(args.join(" ")).toContain("isDraft");
      return JSON.stringify(pr);
    }
    if (args[1] === "list") {
      expect(args).toContain(branch);
      expect(args).toContain("all");
      return JSON.stringify(state.list);
    }
    if (args[1] === "create") state.creates++;
    throw new Error("unexpected command");
  };
  const run = (file: "git" | "gh", args: string[]): string =>
    file === "git" ? gitRun(args) : ghRun(args);
  const input: CorrectionPush = {
    cwd,
    repo,
    baseBranch: "main",
    branch,
    base,
    failed,
    child,
    login: "tester",
    number: 11,
    url: pr.url,
    check: "unit",
    requiredChecks: ["unit", "lint"],
  };
  const remoteHead = (): string =>
    git("ls-remote", upstream, "refs/heads/" + branch).split("\t")[0] ?? "";
  const move = (sha: string): void => {
    git("push", "--force", upstream, sha + ":refs/heads/" + branch);
  };
  return { git, run, input, pr, state, other, remoteHead, move };
}

test("inspect classification", () => {
  const f = fixture();
  const verdict = (rollup: object[]): string => {
    f.pr.statusCheckRollup = rollup;
    return inspectCorrection(f.input, f.run).verdict;
  };
  const inspection = inspectCorrection(f.input, f.run);
  expect(inspection.verdict).toBe("eligible");
  expect(inspection.branchHead).toBe(f.input.failed);
  expect(inspection.baseHead).toBe(f.input.base);
  expect(inspection.pr.number).toBe(11);
  expect(verdict([failure("unit"), failure("lint")])).toBe("unrelated");
  expect(verdict([failure("unit"), success("lint"), failure("docs")])).toBe("eligible");
  expect(verdict([failure("unit"), success("lint"), { name: "docs", status: "COMPLETED" }])).toBe(
    "eligible",
  );
  expect(verdict([failure("unit"), { context: "lint", state: "ERROR" }])).toBe("unrelated");
  expect(verdict([failure("unit"), success("lint"), skipped("deploy")])).toBe("eligible");
  expect(verdict([failure("unit"), skipped("lint")])).toBe("wait");
  expect(verdict([skipped("unit"), success("lint")])).toBe("unrelated");
  expect(verdict([success("unit"), failure("lint")])).toBe("unrelated");
  expect(verdict([failure("unit"), { context: "unit", state: "FAILURE" }, success("lint")])).toBe(
    "ambiguous",
  );
  expect(verdict([success("lint")])).toBe("ambiguous");
  expect(verdict([failure("unit"), success("lint"), { state: "SUCCESS" }])).toBe("ambiguous");
  expect(verdict([failure("unit"), { name: "lint", status: "IN_PROGRESS" }])).toBe("wait");
  expect(verdict([failure("unit")])).toBe("wait");
  expect(verdict([failure("unit"), success("lint"), { context: "ci/x", state: "PENDING" }])).toBe(
    "eligible",
  );
  expect(verdict([failure("unit"), success("lint"), { context: "lint", state: "PENDING" }])).toBe(
    "wait",
  );
  f.pr.statusCheckRollup = [failure("unit"), success("lint")];
  f.pr.headRefOid = f.input.child;
  expect(inspectCorrection(f.input, f.run).verdict).toBe("stale");
  f.pr.headRefOid = f.input.failed;
  f.move(f.other);
  expect(inspectCorrection(f.input, f.run).verdict).toBe("stale");
  f.pr.isDraft = false;
  expect(inspectCorrection(f.input, f.run).verdict).toBe("edited");
  expect(f.state.pushes).toHaveLength(0);
}, 60000);

test("edited draft refused before any push", () => {
  const mutations: ((f: Fixture) => void)[] = [
    (f): void => {
      f.pr.isDraft = false;
    },
    (f): void => {
      f.pr.author = { login: "other" };
    },
    (f): void => {
      f.pr.baseRefName = "develop";
    },
    (f): void => {
      f.pr.isCrossRepository = true;
    },
    (f): void => {
      f.pr.url = "https://github.com/fixture/demo/pull/12";
    },
    (f): void => {
      f.pr.state = "CLOSED";
    },
    (f): void => {
      f.pr.state = "MERGED";
    },
    (f): void => {
      f.pr.headRefName = "feat/scoped-" + "b".repeat(32);
    },
    (f): void => {
      f.pr.headRefOid = f.other;
    },
    (f): void =>
      void f.state.list.push({ number: 12, url: "https://github.com/fixture/demo/pull/12" }),
    (f): void => {
      f.state.list = [];
    },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    let error: unknown;
    try {
      publishCorrection(f.input, f.run, () => true);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CorrectionRefusal);
    expect((error as CorrectionRefusal).code).toBe("edited");
    expect(f.state.pushes).toHaveLength(0);
    expect(f.remoteHead()).toBe(f.input.failed);
    if (f.state.list.length === 1 && f.pr.headRefOid === f.input.failed)
      expect(inspectCorrection(f.input, f.run).verdict).toBe("edited");
  }
}, 120000);

test("fast-forward with lease on the failed head", () => {
  const f = fixture();
  f.pr.statusCheckRollup = [];
  let asked = 0;
  const result = publishCorrection(f.input, f.run, () => {
    asked++;
    return true;
  });
  expect(result).toEqual({ status: "pending", pushed: true });
  expect(asked).toBe(1);
  expect(f.state.pushes).toHaveLength(1);
  const args = f.state.pushes[0]!;
  expect(args).toContain("--force-with-lease=refs/heads/" + f.input.branch + ":" + f.input.failed);
  expect(args[args.length - 1]).toBe(f.input.child + ":refs/heads/" + f.input.branch);
  expect(args.some((arg) => arg.startsWith("+"))).toBe(false);
  expect(args).not.toContain("--force");
  expect(args).not.toContain("--no-verify");
  expect(args).not.toContain("--force-with-lease=refs/heads/" + f.input.branch + ":");
  expect(f.state.creates).toBe(0);
  expect(f.remoteHead()).toBe(f.input.child);
  expect(f.git("rev-parse", f.input.child + "^")).toBe(f.input.failed);
  expect(f.pr.number).toBe(11);
  f.pr.statusCheckRollup = [success("unit"), success("lint")];
  expect(publishCorrection(f.input, f.run, () => true)).toEqual({
    status: "passed",
    pushed: false,
  });
  expect(f.state.pushes).toHaveLength(1);
}, 60000);

test("raced, moved or non-fast-forward refused", () => {
  const moved = fixture();
  moved.move(moved.other);
  let error: unknown;
  try {
    publishCorrection(moved.input, moved.run, () => true);
  } catch (caught) {
    error = caught;
  }
  expect((error as CorrectionRefusal).code).toBe("changed");
  expect(moved.state.pushes).toHaveLength(0);
  expect(moved.remoteHead()).toBe(moved.other);

  const raced = fixture();
  raced.state.race = true;
  expect(() => publishCorrection(raced.input, raced.run, () => true)).toThrow();
  expect(raced.state.pushes).toHaveLength(1);
  expect(raced.remoteHead()).toBe(raced.other);

  const shapes: ((f: Fixture) => Partial<CorrectionPush>)[] = [
    (f): Partial<CorrectionPush> => ({
      child: f.git("commit-tree", f.input.child + "^{tree}", "-p", f.input.base, "-m", "x"),
    }),
    (f): Partial<CorrectionPush> => ({
      child: f.git(
        "commit-tree",
        f.input.child + "^{tree}",
        "-p",
        f.input.failed,
        "-p",
        f.other,
        "-m",
        "merge",
      ),
    }),
    (f): Partial<CorrectionPush> => {
      const failed = f.git(
        "commit-tree",
        f.input.failed + "^{tree}",
        "-p",
        f.input.failed,
        "-m",
        "y",
      );
      f.move(failed);
      const child = f.git("commit-tree", f.input.child + "^{tree}", "-p", failed, "-m", "z");
      return { failed, child };
    },
    (f): Partial<CorrectionPush> => ({ child: f.input.failed }),
    (f): Partial<CorrectionPush> => ({ branch: "main", baseBranch: "main" }),
    (f): Partial<CorrectionPush> => ({ child: f.input.child.slice(1) }),
  ];
  for (const shape of shapes) {
    const f = fixture();
    const input = { ...f.input, ...shape(f) };
    const before = f.remoteHead();
    expect(() => publishCorrection(input, f.run, () => true)).toThrow();
    expect(f.state.pushes).toHaveLength(0);
    expect(f.remoteHead()).toBe(before);
  }
}, 120000);

test("lost response and sync lag", () => {
  const landed = fixture();
  landed.move(landed.input.child);
  landed.pr.headRefOid = landed.input.child;
  expect(publishCorrection(landed.input, landed.run, () => false)).toEqual({
    status: "failed",
    pushed: false,
  });
  expect(landed.state.pushes).toHaveLength(0);

  const lagging = fixture();
  lagging.move(lagging.input.child);
  expect(publishCorrection(lagging.input, lagging.run, () => true)).toEqual({
    status: "syncing",
    pushed: false,
  });
  expect(lagging.state.pushes).toHaveLength(0);

  const revoked = fixture();
  let error: unknown;
  try {
    publishCorrection(revoked.input, revoked.run, () => false);
  } catch (caught) {
    error = caught;
  }
  expect((error as CorrectionRefusal).code).toBe("revoked");
  expect(revoked.state.pushes).toHaveLength(0);
  expect(revoked.remoteHead()).toBe(revoked.input.failed);

  const slow = fixture();
  slow.state.lag = true;
  expect(publishCorrection(slow.input, slow.run, () => true)).toEqual({
    status: "syncing",
    pushed: true,
  });
  expect(slow.remoteHead()).toBe(slow.input.child);
}, 60000);
