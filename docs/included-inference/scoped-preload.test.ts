import { expect, test } from "bun:test";
import { copyFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("scoped launcher accepts registered worktrees and only one local inference POST", () => {
  const dir = mkdtempSync(join(tmpdir(), "scoped-test-"));
  const root = join(dir, "repo");
  const worktree = join(dir, "worktree");
  const unrelated = join(dir, "other");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_COMMITTER_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["/usr/bin/git", "-C", root, ...args], { env });
    expect(result.exitCode).toBe(0);
  };
  try {
    mkdirSync(root);
    mkdirSync(unrelated);
    git("init", "--quiet");
    git("commit", "--allow-empty", "-m", "fixture");
    git("worktree", "add", "--detach", worktree);
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ [realpathSync(root)]: "approved" }));
    copyFileSync(join(import.meta.dir, "work-session.ts"), join(dir, "work-session.ts"));
    copyFileSync(join(import.meta.dir, "scoped-preload.ts"), join(dir, "loopback.ts"));
    writeFileSync(
      join(dir, "fixture.ts"),
      `
      globalThis.fetch=async (url,init)=>new Response(JSON.parse(init.body).project);
      await import("./loopback.ts");
      const post=(url,body={})=>fetch(url,{method:"POST",body:JSON.stringify(body)}).then(r=>r.text()).catch(()=>"blocked");
      const base="http://127.0.0.1:7947/included/v1/";
      console.log(await post("https://example.invalid"),await post(base+"messages?beta=true&other=1"),
        await post(base+"responses",{project:"other"}),await post(base+"responses",{message:"[penumbra] In-worker turn retry:"}),
        await post(base+process.argv[2],{messages:[{content:[{text:"[penumbra] In-worker turn retry: an earlier attempt"}]}]}),
        await post(base+process.argv[2],{messages:[{content:[{text:"Review the literal [penumbra] In-worker turn retry: in this module"}]}]}),await post(base+"responses"));
    `,
    );
    const run = (path: string, endpoint: string) =>
      Bun.spawnSync(
        [process.execPath, "--no-env-file", "--no-install", join(dir, "fixture.ts"), endpoint],
        { env: { ...env, PENUMBRA_LAUNCH_ROOT: path }, cwd: dir },
      );
    for (const [path, endpoint] of [
      [root, "responses"],
      [worktree, "messages?beta=true"],
    ] as const) {
      const result = run(path, endpoint);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(
        "blocked blocked blocked blocked blocked approved blocked",
      );
    }
    const denied = run(unrelated, "responses");
    expect(denied.exitCode).not.toBe(0);
    expect(denied.stderr.toString()).toContain("unregistered dispatch root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pi can fit the explicit handoff and local preamble without reducing output", async () => {
  for (const name of ["openai-fast", "anthropic-fast"]) {
    const { providers } = await Bun.file(import.meta.dir + "/" + name + ".json").json();
    const [model] = providers.llamactl.models;
    // Pi estimates each text at 3.5 characters per token before Sirius removes the preamble.
    const estimated = 2 * Math.ceil(96000 / 3.5);
    expect(model.contextWindow - estimated - 4096).toBeGreaterThanOrEqual(8192);
    expect(model.maxTokens).toBe(4096);
  }
});
