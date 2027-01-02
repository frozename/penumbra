import { getGithubRepo, loadProjectRegistry, reconcileModeOf, verifyArgvOf } from "@penumbra/core";
import { isKnownNonGitProject } from "@penumbra/core/projects/composed-registry";
import { hooklessGitArgv } from "@penumbra/core/worktree/git-hooks";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { matchesOrigin } from "./delivery-github.js";

export interface Policy {
  project_id: string;
  root: string;
  repo: string;
  baseBranch: string;
  login: string;
  commands: string[];
  jobs: string[];
  rules: string[];
  testPorts?: number[];
  requiredChecks?: string[];
}

const plainWord = /^(?:[A-Za-z0-9_-]+|\/[A-Za-z0-9_@%+:,./-]+)(?: [A-Za-z0-9_@%+:,./=-]+)*$/;
const path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}
function strings(value: unknown, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((s: unknown) => typeof s === "string" && pattern.test(s)) &&
    unique(value as string[])
  );
}
const ephemeralStart = 49152;
const inferencePorts = [7947, 17967];
function validPorts(ports: number[]): boolean {
  return (
    Array.isArray(ports) &&
    ports.length <= 16 &&
    new Set(ports).size === ports.length &&
    ports.every(
      (port) =>
        Number.isInteger(port) &&
        port >= 1024 &&
        port < ephemeralStart &&
        !inferencePorts.includes(port),
    )
  );
}
function valid(value: unknown): value is Policy {
  if (!value || typeof value !== "object") return false;
  const p = value as Policy;
  return (
    Object.keys(p)
      .filter((key) => key !== "testPorts" && key !== "requiredChecks")
      .sort()
      .join(",") === "baseBranch,commands,jobs,login,project_id,repo,root,rules" &&
    (!Object.hasOwn(p, "testPorts") || (p.testPorts !== undefined && validPorts(p.testPorts))) &&
    (!Object.hasOwn(p, "requiredChecks") ||
      (strings(p.requiredChecks, /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+(),:/-]{0,119}$/u) &&
        p.requiredChecks.length > 0 &&
        p.requiredChecks.length <= 32 &&
        p.requiredChecks.every((name) => name.trim() === name))) &&
    typeof p.project_id === "string" &&
    /^[a-z][a-z0-9_-]*$/.test(p.project_id) &&
    typeof p.root === "string" &&
    isAbsolute(p.root) &&
    resolve(p.root) === p.root &&
    !/[\0\r\n]/.test(p.root) &&
    typeof p.repo === "string" &&
    /^[a-z\d][a-z\d-]*\/[a-z\d][a-z\d._-]*$/i.test(p.repo) &&
    !p.repo.endsWith(".git") &&
    typeof p.login === "string" &&
    /^[a-z\d][a-z\d-]*$/i.test(p.login) &&
    typeof p.baseBranch === "string" &&
    /^[a-z\d][a-z\d._/-]*$/i.test(p.baseBranch) &&
    !/(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$)/.test(p.baseBranch) &&
    strings(p.commands, plainWord) &&
    p.commands.length > 0 &&
    strings(p.jobs, /^[a-f0-9]{64}$/) &&
    strings(p.rules, /^[a-z0-9-]{1,64}$/)
  );
}

export function readPrivateJson(dir: string, name: string, max: number, optional = false): unknown {
  const owner = process.getuid?.();
  const info = lstatSync(dir);
  const file = join(dir, name);
  if (!info.isDirectory() || info.uid !== owner || info.mode & 0o077)
    throw new Error("Private delivery directory required");
  if (optional && !lstatSync(file, { throwIfNoEntry: false })) return undefined;
  if (realpathSync(file) !== file) throw new Error("Private delivery directory required");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== owner ||
      stat.mode & 0o077 ||
      stat.size > max
    )
      throw new Error("Private delivery policy required");
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}

export function deliveryPolicies(storageRoot: string): Policy[] {
  const dir = join(realpathSync(storageRoot), "scoped-work");
  const entries = readPrivateJson(dir, "delivery.json", 262144) as Policy[];
  if (
    !Array.isArray(entries) ||
    entries.length > 7 ||
    !entries.every(valid) ||
    !unique(entries.map((p) => p.project_id)) ||
    !unique(entries.map((p) => p.root)) ||
    !unique(entries.map((p) => p.repo.toLowerCase())) ||
    !unique(entries.flatMap((p) => p.jobs)) ||
    !unique(entries.flatMap((p) => p.rules))
  )
    throw new Error("Invalid delivery policies");
  return entries;
}

function runGit(cwd: string, argv: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...argv], {
    cwd,
    env: { PATH: path, HOME: homedir(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    timeout: 10000,
    maxBuffer: 8192,
  });
  if (!result.success) throw new Error("Cannot inspect delivery repository");
  return result.stdout.toString().replace(/\n$/, "");
}

function git(cwd: string, ...args: string[]): string {
  return runGit(cwd, hooklessGitArgv(args));
}

// The delivery lane deliberately keeps the repository's own hooks as a
// verification gate; the hook fence must not mask the configuration under
// observation, because a `-c core.hooksPath=/dev/null` prefix would itself
// become the value `config --get core.hooksPath` reports.
function gitObserved(cwd: string, ...args: string[]): string {
  return runGit(cwd, args);
}

function checkOrigin(p: Policy, cwd: string): void {
  for (const flag of [[], ["--push"]]) {
    if (!matchesOrigin(git(cwd, "remote", "get-url", ...flag, "--all", "origin"), p.repo))
      throw new Error("Unexpected delivery origin");
  }
}

export function validatePolicy(p: Policy): void {
  validatedTests(p);
}

function validatedTests(p: Policy): readonly string[] {
  if (!valid(p)) throw new Error("Invalid delivery policy");
  const registry = loadProjectRegistry();
  const entry = registry.get(p.project_id);
  if (
    !entry ||
    isKnownNonGitProject(registry, p.project_id) ||
    reconcileModeOf(entry) === "off" ||
    getGithubRepo(entry) !== p.repo ||
    realpathSync(entry.root_path) !== p.root ||
    git(p.root, "rev-parse", "--show-toplevel") !== p.root
  )
    throw new Error("Delivery registration changed");
  const verify = verifyArgvOf(entry);
  if (verify) {
    let next = 0;
    for (const argv of [...verify.typecheck, ...verify.tests]) {
      const index = p.commands.indexOf(argv.join(" "), next);
      if (index === -1) throw new Error("Missing registered verification");
      next = index + 1;
    }
  }
  checkOrigin(p, p.root);
  return entry.verify?.tests ?? [];
}

function isolated(p: Policy, cwd: string): string {
  const common = (dir: string): string =>
    git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const gitDir = common(p.root);
  if (
    realpathSync(cwd) !== cwd ||
    cwd === p.root ||
    cwd.startsWith(p.root + "/") ||
    !lstatSync(join(cwd, ".git")).isFile() ||
    git(cwd, "rev-parse", "--show-toplevel") !== cwd ||
    common(cwd) !== gitDir ||
    git(cwd, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD"
  )
    throw new Error("Detached delivery worktree required");
  checkOrigin(p, cwd);
  if (lstatSync(join(cwd, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Independent worktree install required");
  return gitDir;
}

const gateProfile = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata system-socket)
(allow signal (target self) (target children))
(allow file-read* (subpath (param "TREE")) (subpath (param "HOME"))
  (subpath (param "COMMON")) (literal (param "TOOL"))
  (literal "/") (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/share")
  (subpath "/usr/lib") (subpath "/System/Library") (subpath "/Library/Developer")
  (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/Cellar")
  (subpath "/opt/homebrew/etc/openssl@4") (subpath "/opt/homebrew/etc/openssl@3")
  (subpath "/opt/homebrew/etc/ca-certificates")
  (literal "/opt/homebrew/etc/gitconfig") (literal "/opt/homebrew/etc/gitattributes")
  (literal "/private/etc/localtime") (literal "/private/etc/hosts")
  (literal "/private/etc/resolv.conf") (subpath "/private/var/db/timezone")
  (literal "/dev/urandom") (literal "/dev/null") (literal "/dev/random"))
(allow file-write* (subpath (param "TREE")) (subpath (param "HOME")) (literal "/dev/null"))
(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.dnssd.service") (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.SystemConfiguration.configd"))
`;

function reservedPorts(cwd: string): number[] {
  const protectedPorts = [...inferencePorts];
  const storage = resolve(cwd, "../../..");
  if (dirname(cwd) === join(storage, "scoped-work", "trees")) {
    for (const name of ["port", "worker-port"]) {
      const file = join(storage, name);
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isFile() || info.size > 16) throw new Error("Invalid service port");
      const port = Number(readFileSync(file, "utf8").trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("Invalid service port");
      protectedPorts.push(port);
    }
  }
  return protectedPorts;
}

function localTests(cwd: string, extra: number[]): string {
  const protectedPorts = reservedPorts(cwd);
  // Overlapping wildcard grants and per-port denials do not reliably isolate
  // services on macOS. Enumerate only eligible TCP fixtures in bounded clauses.
  const ports = [...extra];
  for (let port = ephemeralStart; port <= 65535; port++) ports.push(port);
  const allowed = ports.filter((port) => !protectedPorts.includes(port));
  let rules = '(allow network-bind network-inbound (local tcp "localhost:*"))';
  for (let i = 0; i < allowed.length; i += 256) {
    const hosts = allowed.slice(i, i + 256).map((port) => '"localhost:' + String(port) + '"');
    rules += "(allow network-outbound (remote tcp " + hosts.join(" ") + "))\n";
  }
  return rules;
}

function install(executable: string, args: string[]): boolean {
  return (
    (executable.endsWith("/bun") && args[0] === "install" && args.includes("--frozen-lockfile")) ||
    (executable.endsWith("/npm") && args[0] === "ci")
  );
}

export function hookBin(p: Policy): string {
  const tool = p.commands[0]?.split(" ")[0] ?? "";
  if (isAbsolute(tool) && /\/(?:bun|npm|node)$/.test(tool)) return dirname(tool);
  return tool === "npm" || tool === "node" ? "/opt/homebrew/bin" : dirname(process.execPath);
}

export function verifyHooks(cwd: string): void {
  const paths = new Set(git(cwd, "ls-files", "--", ".husky", ".githooks").split("\n"));
  const names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push"];
  const husky = names.filter((name) => paths.has(".husky/" + name));
  const tracked = names.filter((name) => paths.has(".githooks/" + name));
  const hooks = [...husky, ...tracked];
  if (!hooks.length) return;
  const dir = gitObserved(cwd, "config", "--get", "core.hooksPath");
  if (
    (husky.length && dir !== ".husky/_" && dir !== ".husky") ||
    (tracked.length && dir !== ".githooks")
  )
    throw new Error("Unexpected Git hooks directory");
  for (const hook of hooks) {
    const file = join(cwd, dir, hook);
    const st = lstatSync(file);
    if (!st.isFile() || realpathSync(file) !== file || !(st.mode & 0o100))
      throw new Error("Missing executable Git hook");
  }
}

function npmProfile(tool: string, binary: string, parameters: string[]): string {
  if (!isAbsolute(tool) || !tool.endsWith("/npm")) return "";
  if (binary.startsWith("/opt/homebrew/Cellar/") || binary.startsWith("/usr/local/Cellar/"))
    return "";
  const bin = realpathSync(dirname(tool));
  const node = join(bin, "node");
  const pkg = join(bin, "../lib/node_modules/npm");
  const info = lstatSync(node, { throwIfNoEntry: false });
  if (
    !bin.endsWith("/bin") ||
    binary !== join(pkg, "bin/npm-cli.js") ||
    !info?.isFile() ||
    !(info.mode & 0o100)
  )
    throw new Error("Unexpected npm distribution");
  parameters.push("-D", "NODE=" + node, "-D", "NPM=" + pkg);
  return '(allow file-read* (literal (param "NODE")) (subpath (param "NPM")))';
}

function gateCommand(
  cwd: string,
  home: string,
  gitDir: string,
  tool: string,
  args: string[],
  search: string,
  extra: number[],
  file: string,
  registeredTest: boolean,
): string[] {
  if (process.platform !== "darwin") throw new Error("Delivery sandbox unavailable");
  const executable = isAbsolute(tool) ? tool : Bun.which(tool, { PATH: search });
  if (!executable) throw new Error("Missing verification tool");
  const binary = realpathSync(executable);
  const parameters = [
    "-D",
    "TREE=" + cwd,
    "-D",
    "HOME=" + home,
    "-D",
    "COMMON=" + gitDir,
    "-D",
    "TOOL=" + binary,
  ];
  let profile = gateProfile + npmProfile(tool, binary, parameters);
  // Bun reads each ancestor directory during module resolution. Never grant the subtrees.
  const parents = new Set<string>();
  for (const target of [cwd, home, binary]) {
    for (let dir = dirname(target); dir !== "/"; dir = dirname(dir)) parents.add(dir);
  }
  for (const [index, parent] of [...parents].entries()) {
    const name = "P" + String(index);
    parameters.push("-D", name + "=" + parent);
    profile += '(allow file-read* (literal (param "' + name + '")))';
  }
  if (install(executable, args))
    profile +=
      '(allow network-outbound (literal "/private/var/run/mDNSResponder") (remote tcp "*:443"))';
  else if (
    registeredTest ||
    args.some((arg) => /^(?:test|test:.*|check(?::ci)?|teste:.*)$/.test(arg))
  )
    profile += localTests(cwd, extra);
  writeFileSync(file, profile, { mode: 0o600, flag: "wx" });
  return ["/usr/bin/sandbox-exec", ...parameters, "-f", file, executable, ...args];
}

export function runGates(p: Policy, cwd: string, admit?: () => void): void {
  const registeredTests = validatedTests(p);
  const gitDir = isolated(p, cwd);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "penumbra-gates-")));
  try {
    const home = join(scratch, "home");
    mkdirSync(home, { mode: 0o700 });
    const deadline = Date.now() + 3600000;
    for (const [index, command] of p.commands.entries()) {
      admit?.();
      const [tool, ...args] = command.split(" ");
      const timeout = deadline - Date.now();
      if (!tool || timeout <= 0) throw new Error("Verification timeout");
      const bin = isAbsolute(tool) ? dirname(tool) : dirname(process.execPath);
      const search = bin + ":" + path;
      const result = Bun.spawnSync(
        gateCommand(
          cwd,
          home,
          gitDir,
          tool,
          args,
          search,
          p.testPorts ?? [],
          join(scratch, String(index) + ".sb"),
          registeredTests.includes(command),
        ),
        {
          cwd,
          env: {
            PATH: search,
            HOME: home,
            TMPDIR: home,
            TMP: home,
            TEMP: home,
            // Let prepare scripts create worktree-local hook shims without ever
            // changing the shared checkout's Git configuration.
            ...(install(resolve(bin, tool), args) ? { GIT_CONFIG: join(home, ".gitconfig") } : {}),
            CI: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
          },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          timeout,
          killSignal: "SIGKILL",
        },
      );
      if (!result.success || result.signalCode || Date.now() > deadline)
        throw new Error("Delivery verification failed at step " + String(index + 1));
    }
    verifyHooks(cwd);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
