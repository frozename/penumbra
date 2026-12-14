import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";

import {
  deliveryPolicies,
  type Policy,
  readPrivateJson,
  runGates,
  validatePolicy,
  verifyHooks,
} from "@src/commands/delivery-policy.js";

const dirs: string[] = [];
const previous = process.env.PENUMBRA_PROJECTS_YAML;
afterEach(() => {
  if (previous === undefined) delete process.env.PENUMBRA_PROJECTS_YAML;
  else process.env.PENUMBRA_PROJECTS_YAML = previous;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): {
  storage: string;
  file: string;
  policy: Policy;
  root: string;
  cwd: string;
  set: (data: unknown) => void;
  register: (override: object) => void;
  git: (...args: string[]) => void;
  prepare: () => void;
} {
  const storage = realpathSync(mkdtempSync(join(tmpdir(), "delivery-")));
  dirs.push(storage);
  const dir = join(storage, "scoped-work");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "delivery.json");
  const registry = join(storage, "projects.yaml");
  process.env.PENUMBRA_PROJECTS_YAML = registry;
  const root = join(storage, "main");
  const cwd = join(dir, "trees", "detached");
  const policy: Policy = {
    project_id: "demo",
    root,
    repo: "example/demo",
    baseBranch: "main",
    login: "tester",
    commands: [process.execPath + " check.ts", "git diff --check"],
    jobs: ["f".repeat(64)],
    rules: ["test-watch"],
  };
  const set = (data: unknown): void => {
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  };
  const register = (override: object): void => {
    writeFileSync(
      registry,
      stringify({
        projects: [
          {
            project_id: policy.project_id,
            root_path: root,
            remote: { kind: "github", repo: policy.repo },
            ...override,
          },
        ],
      }),
    );
  };
  set([policy]);
  register({});
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: root,
        env: { HOME: storage, PATH: "/usr/bin:/bin" },
      },
    );
    if (!result.success) throw new Error(result.stderr.toString());
  };
  const prepare = (): void => {
    mkdirSync(root);
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "base");
    git("remote", "add", "origin", "https://github.com/example/demo.git");
    git("worktree", "add", "--detach", cwd);
  };
  return { storage, file, policy, root, cwd, set, register, git, prepare };
}

test("only explicit private policies authorize queue ids or watches", () => {
  const f = fixture();
  expect(deliveryPolicies(f.storage)).toEqual([f.policy]);
  const extra = { ...f.policy, testPorts: [32123] };
  f.set([extra]);
  expect(deliveryPolicies(f.storage)).toEqual([extra]);
  for (const override of [
    { testPorts: ["1234"] },
    { testPorts: [80] },
    { testPorts: [7947] },
    { testPorts: [17967] },
    { testPorts: [3456, 3456] },
    { testPorts: [99999] },
    { jobs: ["ab"] },
    { jobs: ["A".repeat(64)] },
    { rules: ["*"] },
    { rules: ["one", "one"] },
    { commands: [] },
    { commands: ["bun test && git push"] },
    { commands: ["./tool verify"] },
    { commands: ["bun  test"] },
    { login: "-option" },
    { baseBranch: "../next" },
    { root: "relative" },
    { repo: "../repo" },
    { extra: true },
  ]) {
    f.set([{ ...f.policy, ...override }]);
    expect(() => deliveryPolicies(f.storage)).toThrow();
  }
  f.set([f.policy, f.policy]);
  expect(() => deliveryPolicies(f.storage)).toThrow();
  f.set([f.policy]);
  chmodSync(f.file, 0o644);
  expect(() => deliveryPolicies(f.storage)).toThrow();
  chmodSync(f.file, 0o600);
  linkSync(f.file, f.file + ".copy");
  expect(() => deliveryPolicies(f.storage)).toThrow();
  rmSync(f.file);
  symlinkSync(f.file + ".copy", f.file);
  expect(() => deliveryPolicies(f.storage)).toThrow();
});

test("registry identity and every effective fetch and push remote must agree", () => {
  const f = fixture();
  f.prepare();
  expect(() => {
    validatePolicy(f.policy);
  }).not.toThrow();
  f.git("remote", "set-url", "origin", "git@github.com:example/demo.git");
  expect(() => {
    validatePolicy(f.policy);
  }).not.toThrow();
  for (const override of [
    { reconcile: "off" },
    { remote: { kind: "github", repo: "other/demo" } },
    { root_path: f.cwd },
  ]) {
    f.register(override);
    expect(() => {
      validatePolicy(f.policy);
    }).toThrow();
  }
  f.register({});
  f.git("remote", "set-url", "--push", "origin", "https://github.com/other/demo.git");
  expect(() => {
    validatePolicy(f.policy);
  }).toThrow();
  f.git("remote", "set-url", "--push", "origin", "https://github.com/example/demo.git");
  f.git("remote", "set-url", "--add", "--push", "origin", "https://github.com/other/demo.git");
  expect(() => {
    validatePolicy(f.policy);
  }).toThrow();
  f.git("config", "--unset-all", "remote.origin.pushurl");
  f.git("remote", "set-url", "origin", "https://github.com.example.invalid/example/demo.git");
  expect(() => {
    validatePolicy(f.policy);
  }).toThrow();
}, 30000);

test("registry gates cannot be omitted or reordered", () => {
  const f = fixture();
  f.prepare();
  f.register({ verify: { typecheck: ["bun run typecheck"], tests: ["bun test"] } });
  for (const commands of [f.policy.commands, ["bun test", "bun run typecheck"]])
    expect(() => {
      validatePolicy({ ...f.policy, commands });
    }).toThrow();
  expect(() => {
    validatePolicy({
      ...f.policy,
      commands: ["bun install --frozen-lockfile", "bun run typecheck", "bun test"],
    });
  }).not.toThrow();
}, 30000);

test.skipIf(process.platform !== "darwin")(
  "verification uses the pinned binary, a private temporary home and no ambient credentials, and stops at the first failure",
  () => {
    const f = fixture();
    f.prepare();
    writeFileSync(
      join(f.cwd, "check.ts"),
      `
    import { statSync } from "node:fs";
    if (process.env.DELIVERY_SENTINEL || statSync(process.env.HOME).mode & 0o077) process.exit(1);
    await Bun.write("proof",JSON.stringify([process.env.HOME,process.execPath,Bun.which("bun")]));
  `,
    );
    const before = process.env.DELIVERY_SENTINEL;
    try {
      process.env.DELIVERY_SENTINEL = "fixture";
      runGates(f.policy, f.cwd);
    } finally {
      if (before === undefined) delete process.env.DELIVERY_SENTINEL;
      else process.env.DELIVERY_SENTINEL = before;
    }
    const proof = join(f.cwd, "proof");
    const [home, exe, found] = JSON.parse(readFileSync(proof, "utf8")) as [string, string, string];
    expect(existsSync(home)).toBe(false);
    expect(exe).toBe(process.execPath);
    expect(found).toBe(process.execPath);
    rmSync(proof);
    expect(() => {
      runGates({ ...f.policy, commands: ["false", ...f.policy.commands] }, f.cwd);
    }).toThrow();
    expect(existsSync(proof)).toBe(false);
  },
  30000,
);

test("no gate runs on the primary checkout, a foreign tree, a branch or a shared install", () => {
  const f = fixture();
  f.prepare();
  const other = fixture();
  other.prepare();
  const policy = { ...other.policy, commands: ["true"] };
  for (const cwd of [other.root, f.cwd])
    expect(() => {
      runGates(policy, cwd);
    }).toThrow();
  other.git("-C", other.cwd, "switch", "-c", "work");
  expect(() => {
    runGates(policy, other.cwd);
  }).toThrow();
  other.git("-C", other.cwd, "switch", "--detach");
  symlinkSync(other.root, join(other.cwd, "node_modules"));
  expect(() => {
    runGates(policy, other.cwd);
  }).toThrow();
}, 30000);

test.skipIf(process.platform !== "darwin")(
  "gate scripts cannot read the operator policy or write to the registered checkout",
  () => {
    const f = fixture();
    f.prepare();
    const spill = join(f.root, "spill");
    writeFileSync(
      join(f.cwd, "check.ts"),
      `
    import { readFileSync, writeFileSync } from "node:fs";
    let denied=0;
    try { readFileSync(${JSON.stringify(f.file)}); } catch { denied++; }
    try { writeFileSync(${JSON.stringify(spill)},"unexpected"); } catch { denied++; }
    if(denied!==2)process.exit(1);
  `,
    );
    runGates(f.policy, f.cwd);
    expect(existsSync(spill)).toBe(false);
  },
  30000,
);

test.skipIf(process.platform !== "darwin")(
  "only the exact registered script gets loopback fixtures without a test subcommand",
  () => {
    const f = fixture();
    f.prepare();
    const check = process.execPath + " check.ts";
    const suite = process.execPath + " scripts/test-each.ts";
    f.register({ verify: { typecheck: [check], tests: [suite] } });
    mkdirSync(join(f.cwd, "scripts"));
    const script = `
      let allowed = false;
      try {
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
        try {
          const reply = await fetch("http://127.0.0.1:" + server.port);
          allowed = (await reply.text()) === "ok";
        } finally {
          server.stop(true);
        }
      } catch {}
      const expected = process.argv[1].endsWith("/scripts/test-each.ts") && process.argv.length === 2;
      if (allowed !== expected) process.exit(1);
    `;
    writeFileSync(join(f.cwd, "check.ts"), script);
    writeFileSync(join(f.cwd, "scripts/test-each.ts"), script);
    const commands = [check, suite + " unrelated", suite];
    expect(() => {
      runGates({ ...f.policy, commands }, f.cwd);
    }).not.toThrow();
  },
  60000,
);

test.skipIf(process.platform !== "darwin")(
  "loopback test fixtures are reachable but protected service ports are not",
  () => {
    const f = fixture();
    f.prepare();
    const listen = (): Bun.Server<undefined> =>
      Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("test") });
    const fixtureServer = listen();
    const protectedServer = listen();
    try {
      const policy = { ...f.policy, commands: [process.execPath + " check.ts test"] };
      writeFileSync(join(f.storage, "port"), String(protectedServer.port));
      writeFileSync(
        join(f.cwd, "check.ts"),
        `
      import { connect } from "node:net";
      const reachable=(port)=>new Promise(resolve=>{
        const socket=connect(port,"127.0.0.1");
        socket.on("error",()=>resolve(false));
        socket.on("connect",()=>{socket.destroy();resolve(true)});
      });
      setTimeout(()=>process.exit(2),2000);
      process.exit(await reachable(${String(fixtureServer.port)}) && !await reachable(${String(protectedServer.port)}) ? 0:1);
    `,
      );
      expect(() => {
        runGates(policy, f.cwd);
      }).not.toThrow();
    } finally {
      void fixtureServer.stop(true);
      void protectedServer.stop(true);
    }
  },
  60000,
);

test.skipIf(process.platform !== "darwin")(
  "repository gates keep private scratch after removing TMPDIR and can stop their child fixture",
  () => {
    const f = fixture();
    f.prepare();
    writeFileSync(
      join(f.cwd, "check.ts"),
      `
      import { realpathSync } from "node:fs";
      import { tmpdir } from "node:os";
      delete process.env.TMPDIR;
      const fallback = tmpdir() === process.env.HOME;
      let resolved = false;
      try { resolved = realpathSync("/etc/hosts") === "/private/etc/hosts"; } catch {}
      const child = Bun.spawn(["/bin/sleep", "2"]);
      let stopped = false;
      try { child.kill(); await child.exited; stopped = child.signalCode === "SIGTERM"; } catch {}
      await Bun.write("result", JSON.stringify({fallback, resolved, stopped}));
    `,
    );
    runGates(f.policy, f.cwd);
    expect(JSON.parse(readFileSync(join(f.cwd, "result"), "utf8"))).toEqual({
      fallback: true,
      resolved: true,
      stopped: true,
    });
  },
  30000,
);

test("named CI requirements must be nonempty, unique and readable", () => {
  const f = fixture();
  const valid = { ...f.policy, requiredChecks: ["check (linux)", "build / tests"] };
  f.set([valid]);
  expect(deliveryPolicies(f.storage)).toEqual([valid]);
  for (const requiredChecks of [[], ["x", "x"], [""], ["*"], ["test\nrun"], [23]]) {
    f.set([{ ...f.policy, requiredChecks }]);
    expect(() => deliveryPolicies(f.storage)).toThrow();
  }
});

test.skipIf(process.platform !== "darwin")(
  "frozen installs can set up worktree hooks without changing the shared Git config",
  () => {
    const f = fixture();
    f.prepare();
    f.git("config", "core.hooksPath", ".husky/_");
    const config = join(f.root, ".git/config");
    const before = readFileSync(config, "utf8");
    mkdirSync(join(f.cwd, ".husky"));
    writeFileSync(join(f.cwd, ".husky/pre-commit"), "exit 0\n");
    f.git("-C", f.cwd, "add", ".husky/pre-commit");
    const policy = { ...f.policy, commands: [process.execPath + " install --frozen-lockfile"] };
    writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    expect(() => {
      runGates(policy, f.cwd);
    }).toThrow();
    writeFileSync(
      join(f.cwd, "package.json"),
      JSON.stringify({
        name: "demo",
        version: "1.0.0",
        scripts: {
          prepare:
            "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && cp .husky/pre-commit .husky/_/pre-commit && chmod +x .husky/_/pre-commit",
        },
      }),
    );
    runGates(policy, f.cwd);
    expect(readFileSync(config, "utf8")).toBe(before);
  },
  30000,
);

test("required checks allow localized names and matrix separators", () => {
  const f = fixture();
  const p = { ...f.policy, requiredChecks: ["Validação (Ubuntu, x64)"] };
  f.set([p]);
  expect(deliveryPolicies(f.storage)).toEqual([p]);
});

test.skipIf(process.platform !== "darwin")(
  "a pinned npm gate can read its package but not adjacent packages or installer files",
  () => {
    const f = fixture();
    f.prepare();
    const dist = join(f.storage, "runtime");
    const bin = join(dist, "bin");
    const lib = join(dist, "lib/node_modules/npm");
    const cli = join(lib, "bin/npm-cli.js");
    mkdirSync(bin, { recursive: true });
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(join(bin, "node"), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o700 });
    writeFileSync(join(lib, "package.json"), "{}");
    writeFileSync(join(dist, "lib/node_modules/other"), "private");
    writeFileSync(join(bin, "other"), "private");
    writeFileSync(
      cli,
      `#!/usr/bin/env node
set -eu
cat "${lib}/package.json" > result
if cat "${dist}/lib/node_modules/other" >/dev/null 2>&1; then exit 1; fi
if cat "${bin}/other" >/dev/null 2>&1; then exit 1; fi
`,
      { mode: 0o700 },
    );
    const npm = join(bin, "npm");
    symlinkSync(cli, npm);
    runGates({ ...f.policy, commands: [npm + " run check"] }, f.cwd);
    expect(readFileSync(join(f.cwd, "result"), "utf8")).toBe("{}");
    const alias = join(f.storage, "alias");
    symlinkSync(dist, alias);
    rmSync(join(f.cwd, "result"));
    runGates({ ...f.policy, commands: [join(alias, "bin/npm") + " run check"] }, f.cwd);
    expect(readFileSync(join(f.cwd, "result"), "utf8")).toBe("{}");
    rmSync(npm);
    const unrelated = join(f.storage, "different/bin/npm-cli.js");
    mkdirSync(dirname(unrelated), { recursive: true });
    writeFileSync(unrelated, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    symlinkSync(unrelated, npm);
    expect(() => {
      runGates({ ...f.policy, commands: [npm + " run check"] }, f.cwd);
    }).toThrow("Unexpected npm distribution");
  },
  30000,
);

test("tracked Git hooks must be active and executable in the delivery worktree", () => {
  const f = fixture();
  f.prepare();
  const dir = join(f.cwd, ".githooks");
  mkdirSync(dir);
  for (const name of ["pre-commit", "commit-msg", "pre-push"])
    writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  f.git("-C", f.cwd, "add", ".githooks");
  f.git("config", "core.hooksPath", ".husky/_");
  expect(() => {
    verifyHooks(f.cwd);
  }).toThrow();
  f.git("config", "core.hooksPath", ".githooks");
  verifyHooks(f.cwd);
  chmodSync(join(dir, "pre-push"), 0o600);
  expect(() => {
    verifyHooks(f.cwd);
  }).toThrow();
  chmodSync(join(dir, "pre-push"), 0o700);
  rmSync(join(dir, "commit-msg"));
  symlinkSync(join(dir, "pre-commit"), join(dir, "commit-msg"));
  expect(() => {
    verifyHooks(f.cwd);
  }).toThrow();
  rmSync(join(dir, "commit-msg"));
  writeFileSync(join(dir, "commit-msg"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  mkdirSync(join(f.cwd, ".husky"));
  writeFileSync(join(f.cwd, ".husky/pre-commit"), "exit 0\n");
  f.git("-C", f.cwd, "add", ".husky/pre-commit");
  expect(() => {
    verifyHooks(f.cwd);
  }).toThrow();
}, 30000);

test.skipIf(process.platform !== "darwin" || !existsSync("/opt/homebrew/bin/npm"))(
  "a Homebrew npm reached via another absolute path retains its host profile",
  () => {
    const f = fixture();
    f.prepare();
    const npm = join(f.storage, "host", "bin", "npm");
    mkdirSync(dirname(npm), { recursive: true });
    symlinkSync("/opt/homebrew/bin/npm", npm);
    runGates({ ...f.policy, commands: [npm + " --version"] }, f.cwd);
  },
  30000,
);

test.skipIf(process.platform !== "darwin")(
  "capacity is checked between individual repository commands",
  () => {
    const f = fixture();
    f.prepare();
    writeFileSync(join(f.cwd, "check.ts"), 'await Bun.write("first", "ok");');
    writeFileSync(join(f.cwd, "second.ts"), 'await Bun.write("last", "oops");');
    f.policy.commands[1] = process.execPath + " second.ts";
    let checks = 0;
    expect(() => {
      runGates(f.policy, f.cwd, () => {
        if (++checks > 1) throw new Error("pressure");
      });
    }).toThrow("pressure");
    expect(existsSync(join(f.cwd, "first"))).toBe(true);
    expect(existsSync(join(f.cwd, "last"))).toBe(false);
  },
  30000,
);

test("readPrivateJson keeps deliveryPolicies semantics", () => {
  const f = fixture();
  const dir = dirname(f.file);
  const policyError = "Private delivery policy required";
  const dirError = "Private delivery directory required";
  expect(readPrivateJson(dir, "delivery.json", 262144)).toEqual([f.policy]);
  expect(readPrivateJson(dir, "absent.json", 10, true)).toBeUndefined();
  expect(() => readPrivateJson(dir, "absent.json", 10)).toThrow("ENOENT");
  expect(() => readPrivateJson(dir, "delivery.json", 10, true)).toThrow(policyError);
  rmSync(f.file);
  expect(() => deliveryPolicies(f.storage)).toThrow("ENOENT");
  f.set([f.policy]);
  chmodSync(f.file, 0o644);
  expect(() => deliveryPolicies(f.storage)).toThrow(policyError);
  expect(() => readPrivateJson(dir, "delivery.json", 262144, true)).toThrow(policyError);
  chmodSync(f.file, 0o600);
  linkSync(f.file, f.file + ".copy");
  expect(() => deliveryPolicies(f.storage)).toThrow(policyError);
  expect(() => readPrivateJson(dir, "delivery.json", 262144, true)).toThrow(policyError);
  rmSync(f.file);
  symlinkSync(f.file + ".copy", f.file);
  expect(() => deliveryPolicies(f.storage)).toThrow(dirError);
  expect(() => readPrivateJson(dir, "delivery.json", 262144, true)).toThrow(dirError);
  rmSync(f.file);
  rmSync(f.file + ".copy");
  writeFileSync(
    f.file,
    JSON.stringify([{ ...f.policy, rules: ["x".repeat(64)] }]).padEnd(262145, " "),
    {
      mode: 0o600,
    },
  );
  expect(() => deliveryPolicies(f.storage)).toThrow(policyError);
  writeFileSync(f.file, "{", { mode: 0o600 });
  expect(() => deliveryPolicies(f.storage)).toThrow(SyntaxError);
  expect(() => readPrivateJson(dir, "delivery.json", 262144, true)).toThrow(SyntaxError);
  f.set([f.policy]);
  chmodSync(dir, 0o755);
  expect(() => deliveryPolicies(f.storage)).toThrow(dirError);
  expect(() => readPrivateJson(dir, "absent.json", 10, true)).toThrow(dirError);
  chmodSync(dir, 0o700);
  expect(deliveryPolicies(f.storage)).toEqual([f.policy]);
});
