import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type DraftInput,
  observeDraft,
  preflight,
  publishDraft,
} from "@src/commands/delivery-github.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface MockPR {
  url: string;
  number: number;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  author: { login: string };
  state: string;
  statusCheckRollup: object[];
}
interface Fixture {
  publish: () => ReturnType<typeof publishDraft>;
  preflight: () => string;
  input: DraftInput;
  git: (...args: string[]) => string;
  pr: MockPR;
  state: {
    login: string;
    prs: MockPR[];
    pushes: number;
    creates: number;
    interrupt: boolean;
    occupy: boolean;
  };
  upstream: string;
  remote: { nameWithOwner: string; defaultBranchRef: { name: string }; viewerPermission: string };
  pushed: () => string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "draft-"));
  dirs.push(root);
  const cwd = join(root, "source");
  const upstream = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: { HOME: root, PATH: "/usr/bin:/bin", GIT_ALLOW_PROTOCOL: "file" },
    });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  };
  git("init", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.test");
  git("init", "--bare", upstream);
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("push", upstream, "HEAD:refs/heads/main");
  const repo = "fixture/demo";
  git("remote", "add", "origin", "https://github.com/" + repo + ".git");
  writeFileSync(join(cwd, "candidate.ts"), "export const value = 1;");
  git("add", "candidate.ts");
  git("commit", "-m", "verified");
  const commit = git("rev-parse", "HEAD");
  const branch = "feat/scoped-" + "a".repeat(32);
  const input = {
    cwd,
    repo,
    baseBranch: "main",
    branch,
    base,
    commit,
    login: "tester",
    title: "title",
    body: "details",
  };
  const pr = {
    url: "https://github.com/fixture/demo/pull/11",
    number: 11,
    headRefName: branch,
    headRefOid: commit,
    baseRefName: "main",
    isCrossRepository: false,
    author: { login: "tester" },
    state: "OPEN",
    statusCheckRollup: [] as object[],
  };
  const remote = {
    nameWithOwner: repo,
    defaultBranchRef: { name: "main" },
    viewerPermission: "WRITE",
  };
  const state = {
    login: "tester",
    prs: [] as (typeof pr)[],
    pushes: 0,
    creates: 0,
    interrupt: false,
    occupy: false,
  };
  const gitCommand = (args: string[]): string => {
    if ((args.includes("push") || args.includes("ls-remote")) && !args.includes("--get-url")) {
      const canonical = "https://github.com/" + repo + ".git";
      expect(args).toContain(canonical);
      if (args.includes("push")) {
        state.pushes++;
        expect(args).toContain(commit + ":refs/heads/" + branch);
        expect(args).toContain("--force-with-lease=refs/heads/" + branch + ":");
        expect(args).not.toContain("--force");
        expect(args).not.toContain("--no-verify");
        if (state.occupy) git("push", upstream, base + ":refs/heads/" + branch);
      }
      return git(...args.map((arg) => (arg === canonical ? upstream : arg)));
    }
    return git(...args);
  };
  const run = (file: "git" | "gh", args: string[]): string => {
    if (file === "git") return gitCommand(args);
    if (args[0] === "api") {
      if (!state.login) throw new Error("auth failed");
      return state.login;
    }
    if (args[0] === "repo") return JSON.stringify(remote);
    expect(args).toContain("github.com/" + repo);
    if (args[1] === "list") {
      expect(args).toContain("all");
      expect(args).toContain(branch);
      return JSON.stringify(state.prs);
    }
    if (args[1] === "create") {
      expect(args).toContain("--draft");
      expect(args).toContain("main");
      expect(args).toContain(branch);
      state.creates++;
      state.prs.push(pr);
      if (state.interrupt) throw new Error("interrupted");
      return pr.url;
    }
    throw new Error("unexpected command");
  };
  return {
    publish: (): ReturnType<typeof publishDraft> => publishDraft(input, run),
    preflight: (): string => preflight(input, run),
    input,
    git,
    pr,
    state,
    upstream,
    remote,
    pushed: (): string => git("ls-remote", upstream, "refs/heads/" + branch),
  };
}

test("pushes one pinned commit and creates one draft, then observes only its CI even if main advances", () => {
  const f = fixture();
  expect(f.publish()).toEqual({ number: 11, url: f.pr.url, ci: "pending" });
  expect(f.pushed()).toStartWith(f.input.commit);
  f.git("push", f.upstream, "HEAD:refs/heads/main");
  f.pr.statusCheckRollup = [{ state: "SUCCESS" }, { status: "IN_PROGRESS" }];
  expect(f.publish().ci).toBe("pending");
  f.pr.statusCheckRollup = [{ status: "COMPLETED", conclusion: "FAILURE" }];
  expect(f.publish().ci).toBe("failed");
  f.pr.statusCheckRollup = [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }];
  expect(f.publish().ci).toBe("passed");
  expect(f.state.pushes).toBe(1);
  expect(f.state.creates).toBe(1);
}, 60000);

test("interrupted creation is rediscovered after a new invocation, closed requests are never recycled", () => {
  const f = fixture();
  f.state.interrupt = true;
  expect(f.publish).toThrow();
  expect(f.publish().number).toBe(11);
  f.pr.state = "CLOSED";
  expect(f.publish).toThrow();
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(1);
}, 60000);

test("missing auth, wrong identity, changed owner, insufficient permission and stale default fail before push", () => {
  const f = fixture();
  f.state.login = "";
  expect(f.publish).toThrow();
  f.state.login = "other";
  expect(f.publish).toThrow();
  f.state.login = "tester";
  f.remote.nameWithOwner = "other/demo";
  expect(f.publish).toThrow();
  f.remote.nameWithOwner = f.input.repo;
  f.remote.viewerPermission = "READ";
  expect(f.publish).toThrow();
  f.remote.viewerPermission = "WRITE";
  f.remote.defaultBranchRef.name = "develop";
  expect(f.publish).toThrow();
  expect(f.state.pushes).toBe(0);
  expect(f.state.creates).toBe(0);
}, 60000);

test("refuses a different fetch target or hidden additional push destination", () => {
  const f = fixture();
  f.git("remote", "set-url", "origin", "https://github.com/other/demo");
  expect(f.publish).toThrow();
  f.git("remote", "set-url", "origin", "git@github.com:fixture/demo.git");
  f.git("remote", "set-url", "--add", "--push", "origin", "git@github.com:fixture/demo.git");
  f.git("remote", "set-url", "--add", "--push", "origin", "git@github.com:other/demo.git");
  expect(f.publish).toThrow();
  expect(f.state.pushes).toBe(0);
}, 60000);

test("rejects stale base and mismatched candidate parent", () => {
  const f = fixture();
  f.git("push", f.upstream, "HEAD:refs/heads/main");
  expect(f.publish).toThrow();
  f.input.base = f.input.commit;
  expect(f.publish).toThrow();
  expect(f.state.pushes).toBe(0);
}, 60000);

test("preserves hooks on failed push and never creates an orphan draft", () => {
  const f = fixture();
  writeFileSync(join(f.input.cwd, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(f.publish).toThrow();
  expect(f.pushed()).toBe("");
  expect(f.state.pushes).toBe(1);
  expect(f.state.creates).toBe(0);
}, 60000);

test("even a fast-forward branch collision is rejected, and exact pushes resume without another push", () => {
  const f = fixture();
  const ref = "refs/heads/" + f.input.branch;
  f.git("push", f.upstream, f.input.base + ":" + ref);
  expect(f.publish).toThrow();
  expect(f.pushed()).toStartWith(f.input.base);
  f.git("push", f.upstream, f.input.commit + ":" + ref);
  expect(f.publish().number).toBe(11);
  expect(f.state.pushes).toBe(0);
}, 60000);

test("never adopts a fork PR, another author's PR, a moved head or deleted branch", () => {
  const f = fixture();
  f.publish();
  f.pr.isCrossRepository = true;
  expect(f.publish).toThrow();
  f.pr.isCrossRepository = false;
  f.pr.author.login = "other";
  expect(f.publish).toThrow();
  f.pr.author.login = "tester";
  f.pr.headRefOid = f.input.base;
  expect(f.publish).toThrow();
  f.pr.headRefOid = f.input.commit;
  f.git("push", f.upstream, ":refs/heads/" + f.input.branch);
  expect(f.publish).toThrow();
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(1);
}, 60000);

test("preflights SSH registrations via canonical HTTPS and rejects HTTPS rewrites", () => {
  const f = fixture();
  f.git("remote", "set-url", "origin", "git@github.com:fixture/demo.git");
  expect(f.preflight()).toBe(f.input.base);
  f.git("config", "url.https://example.invalid/.pushInsteadOf", "https://github.com/");
  expect(f.preflight).toThrow();
  f.git("config", "--unset", "url.https://example.invalid/.pushInsteadOf");
  f.git("config", "url.https://example.invalid/.insteadOf", "https://github.com/");
  expect(f.preflight).toThrow();
  expect(f.state.pushes).toBe(0);
}, 60000);

test("a create-only lease refuses a raced fast-forwardable branch without replacing it", () => {
  const f = fixture();
  f.state.occupy = true;
  expect(f.publish).toThrow();
  expect(f.state.pushes).toBe(1);
  expect(f.pushed()).toStartWith(f.input.base);
  expect(f.state.creates).toBe(0);
}, 60000);

test("confirmed CI observation never recreates an absent PR or branch", () => {
  const f = fixture();
  f.input.expected = f.publish();
  f.state.prs = [];
  expect(f.publish).toThrow();
  f.git("push", f.upstream, ":refs/heads/" + f.input.branch);
  expect(f.publish).toThrow();
  expect(f.pushed()).toBe("");
  expect(f.state.pushes).toBe(1);
  expect(f.state.creates).toBe(1);
}, 60000);

test("confirmed CI observation requires the original number and URL on the pinned commit", () => {
  const f = fixture();
  const first = f.publish();
  f.input.expected = { number: first.number + 1, url: first.url };
  expect(f.publish).toThrow();
  f.input.expected = { number: first.number, url: first.url + "0" };
  expect(f.publish).toThrow();
  f.input.expected = first;
  f.pr.statusCheckRollup = [{ state: "SUCCESS" }];
  expect(f.publish()).toEqual({ ...first, ci: "passed" });
  expect(f.state.pushes).toBe(1);
  expect(f.state.creates).toBe(1);
}, 60000);

test("delivery waits for every required check on the pinned head, including late failures", () => {
  const f = fixture();
  f.input.requiredChecks = ["check", "smoke"];
  f.pr.statusCheckRollup = [{ name: "check", status: "COMPLETED", conclusion: "SUCCESS" }];
  expect(f.publish().ci).toBe("pending");
  f.pr.statusCheckRollup.push({ context: "smoke", state: "FAILURE" });
  expect(f.publish().ci).toBe("failed");
  f.pr.statusCheckRollup[1] = { context: "smoke", state: "SUCCESS" };
  expect(f.publish().ci).toBe("passed");
  f.pr.statusCheckRollup.push({ name: "late", status: "COMPLETED", conclusion: "FAILURE" });
  expect(f.publish().ci).toBe("failed");
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(1);
}, 60000);

test("confirmed drafts only use read-only GitHub operations and stop when identity changes", () => {
  const f = fixture();
  const read = (): ReturnType<typeof observeDraft> =>
    observeDraft(
      { ...f.input, requiredChecks: ["check"], number: f.pr.number, url: f.pr.url },
      (file, args) => {
        expect(file).toBe("gh");
        if (args[0] === "api") return f.state.login;
        expect(args.slice(0, 3)).toEqual(["pr", "view", "11"]);
        expect(args).toContain("github.com/fixture/demo");
        return JSON.stringify(f.pr);
      },
    );
  expect(read()).toBe("pending");
  f.pr.statusCheckRollup = [{ name: "check", status: "COMPLETED", conclusion: "SUCCESS" }];
  expect(read()).toBe("passed");
  f.pr.statusCheckRollup = [{ name: "check", status: "COMPLETED", conclusion: "FAILURE" }];
  expect(read()).toBe("failed");
  f.pr.state = "CLOSED";
  expect(read()).toBe("closed");
  f.pr.state = "MERGED";
  expect(read()).toBe("merged");
  f.pr.headRefOid = "1".repeat(40);
  expect(read()).toBe("changed");
  f.state.login = "other";
  expect(read).toThrow();
}, 60000);
