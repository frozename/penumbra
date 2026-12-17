import type { z } from "zod";

import { mergeSpawnEnvLayers, stdioAcpUnsetEnv } from "./spawn-env.js";

/**
 * Settle-before-kill rule for agentic (`read_policy: deny_sensitive`) seats.
 *
 * The agentic preload stops starting POSTs once its post window closes, and
 * the stdio-acp wire watchdog (`requestTimeoutMs`) bounds how long one call
 * may sit idle. The worker's wall-clock kill (`max_wall_clock_ms`, enforced in
 * the agentchat dispatch guard) must therefore land only after the last call
 * the seat could have started has settled: window + request timeout + margin
 * must stay strictly below the wall clock. A seat that breaks the inequality
 * could be killed mid-call, so it is refused at config load, not discovered
 * at dispatch.
 */

/** Matches the agentic preload's own default when the seat arguments omit the window. */
export const AGENTIC_DEFAULT_POST_WINDOW_MS = 1_200_000;
/** Matches the stdio-acp adapter's default wire watchdog when the seat omits requestTimeoutMs. */
export const AGENTIC_DEFAULT_REQUEST_TIMEOUT_MS = 1_200_000;
/** Settle margin between the last possible call's watchdog and the wall-clock kill. */
export const AGENTIC_SETTLE_MARGIN_MS = 30_000;

const POST_WINDOW_KEY = "PENUMBRA_AGENTIC_POST_WINDOW_MS";
const POST_WINDOW_ARG = `${POST_WINDOW_KEY}=`;

export interface AgenticSettleInput {
  read_policy?: string;
  max_wall_clock_ms?: number;
  options?:
    | {
        binary?: string;
        args?: readonly string[];
        requestTimeoutMs?: number;
        env?: Record<string, unknown>;
        env_by_project?: Record<string, Record<string, string>>;
      }
    | Record<string, unknown>;
}

export type AgenticSettleVerdict =
  | { ok: true; applies: false }
  | { ok: true; applies: true; windowMs: number; requestTimeoutMs: number; wallClockMs: number }
  | { ok: false; path: string[]; message: string };

type WindowResolution =
  | { ok: true; windowMs: number }
  | { ok: false; path: string[]; message: string };

function windowRefusal(path: string[], message: string): WindowResolution {
  return { ok: false, path, message: `settle-before-kill: ${message}` };
}

function parseWindow(raw: unknown, path: string[]): WindowResolution {
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value > 0) return { ok: true, windowMs: value };
  return windowRefusal(path, `${POST_WINDOW_KEY} must be a positive integer`);
}

interface EnvLaunch {
  ignoreEnvironment: boolean;
  unsetsWindow: boolean;
  /** The window assignment env(1) applies, if any (last one in the leading run). */
  assignment: string | undefined;
}

const UNKNOWN = "unknown" as const;
const IGNORE_ENV_FLAGS: ReadonlySet<string> = new Set(["-i", "--ignore-environment", "-"]);

function unsetTarget(arg: string): string | undefined {
  if (arg.startsWith("--unset=")) return arg.slice("--unset=".length);
  if (arg.startsWith("-u") && arg.length > 2) return arg.slice(2);
  return undefined;
}

// Consumes env(1)'s leading options and returns the index of the first
// assignment or command word, or "unknown" for any option it cannot model.
// One leading env(1) option: how many arguments it spans, or "unknown".
function envOptionSpan(
  args: readonly unknown[],
  index: number,
  launch: EnvLaunch,
): number | typeof UNKNOWN {
  const arg = args[index] as string;
  if (IGNORE_ENV_FLAGS.has(arg)) {
    launch.ignoreEnvironment = true;
    return 1;
  }
  const separate = arg === "-u" || arg === "--unset";
  const unsetName = separate ? args[index + 1] : unsetTarget(arg);
  if (typeof unsetName !== "string") return UNKNOWN;
  if (unsetName === POST_WINDOW_KEY) launch.unsetsWindow = true;
  return separate ? 2 : 1;
}

function consumeEnvOptions(args: readonly unknown[], launch: EnvLaunch): number | typeof UNKNOWN {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (typeof arg !== "string") return UNKNOWN;
    if (arg === "--") return index + 1;
    if (!arg.startsWith("-")) return index;
    const span = envOptionSpan(args, index, launch);
    if (span === UNKNOWN) return UNKNOWN;
    index += span;
  }
  return index;
}

function isAssignment(arg: unknown): arg is string {
  return typeof arg === "string" && /^[^=]+=/.test(arg);
}

// env(1) applies its options and NAME=VALUE assignments only up to the first
// command word. Anything this parser does not fully understand (-S, -C, -P,
// clustered flags) makes the child environment unknowable, so it is refused.
function parseEnvLaunch(args: readonly unknown[]): EnvLaunch | typeof UNKNOWN {
  const launch: EnvLaunch = {
    ignoreEnvironment: false,
    unsetsWindow: false,
    assignment: undefined,
  };
  const consumed = consumeEnvOptions(args, launch);
  if (consumed === UNKNOWN) return UNKNOWN;
  let index = consumed;
  for (; index < args.length && isAssignment(args[index]); index++) {
    const arg = args[index] as string;
    if (!arg.startsWith(POST_WINDOW_ARG)) continue;
    launch.assignment = arg.slice(POST_WINDOW_ARG.length);
    launch.unsetsWindow = false;
  }
  // After the command word, env(1) applies nothing, but a wrapper it runs
  // (sh -c, a nested env -S) can still set the window where this rule cannot
  // see it. Any mention of the key there is refused.
  const late = args
    .slice(index)
    .some((arg) => typeof arg === "string" && arg.includes(POST_WINDOW_KEY));
  return late ? UNKNOWN : launch;
}

function basename(binary: unknown): string {
  if (typeof binary !== "string") return "";
  const parts = binary.split("/");
  return parts[parts.length - 1] ?? "";
}

function envRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const DEFAULT_WINDOW: WindowResolution = { ok: true, windowMs: AGENTIC_DEFAULT_POST_WINDOW_MS };

// What env(1) in the seat arguments decides on its own: a refusal, a window,
// or undefined when the spawn environment still reaches the child.
function windowFromLaunch(options: Record<string, unknown>): WindowResolution | undefined {
  const args = Array.isArray(options["args"]) ? (options["args"] as unknown[]) : [];
  if (basename(options["binary"]) !== "env") {
    // Anywhere in an argument, not just at its start: `sh -c 'exec env
    // KEY=... bun x'` applies a window this parser cannot see.
    const inArgs = args.some((arg) => typeof arg === "string" && arg.includes(POST_WINDOW_KEY));
    return inArgs
      ? windowRefusal(
          ["options", "args"],
          `${POST_WINDOW_KEY} in the arguments is only applied when the seat launches through env(1)`,
        )
      : undefined;
  }
  const launch = parseEnvLaunch(args);
  if (launch === UNKNOWN) {
    return windowRefusal(
      ["options", "args"],
      `the env(1) arguments do not determine ${POST_WINDOW_KEY}: use plain -i/-u options and set the window in the leading NAME=VALUE run`,
    );
  }
  if (launch.assignment !== undefined) return parseWindow(launch.assignment, ["options", "args"]);
  return launch.ignoreEnvironment || launch.unsetsWindow ? DEFAULT_WINDOW : undefined;
}

interface ProjectOverlay {
  path: string[];
  layer: Record<string, unknown>;
}

// The window one spawn environment gives the child, merged exactly as the
// stdio-acp adapter merges it (spawn-env.ts): inherited, then options.env,
// then the project overlay, with the adapter's unset list skipped in every
// layer. The inherited layer is known only at dispatch.
function spawnWindow(
  options: Record<string, unknown>,
  unset: ReadonlySet<string>,
  inheritedEnv: Readonly<Record<string, string | undefined>> | undefined,
  overlay: ProjectOverlay | undefined,
): WindowResolution {
  const configured = mergeSpawnEnvLayers([envRecord(options["env"]), overlay?.layer], unset);
  if (Object.hasOwn(configured, POST_WINDOW_KEY)) {
    const fromOverlay = overlay !== undefined && Object.hasOwn(overlay.layer, POST_WINDOW_KEY);
    return parseWindow(
      configured[POST_WINDOW_KEY],
      fromOverlay ? overlay.path : ["options", "env"],
    );
  }
  // The adapter strips an unset key from the inherited layer too.
  if (unset.has(POST_WINDOW_KEY)) return DEFAULT_WINDOW;
  if (inheritedEnv === undefined) {
    return windowRefusal(
      ["options", "args"],
      `${POST_WINDOW_KEY} cannot be determined at config load: launch the seat through \`env -i\` or pin the window in options.env`,
    );
  }
  const inherited = inheritedEnv[POST_WINDOW_KEY];
  return inherited === undefined ? DEFAULT_WINDOW : parseWindow(inherited, ["options", "env"]);
}

function projectOverlays(options: Record<string, unknown>): ProjectOverlay[] {
  const out: ProjectOverlay[] = [];
  for (const key of ["env_by_project", "envByProject"]) {
    const overlays = envRecord(options[key]);
    if (overlays === undefined) continue;
    for (const [project, value] of Object.entries(overlays)) {
      const layer = envRecord(value);
      if (layer !== undefined) out.push({ path: ["options", key, project], layer });
    }
  }
  return out;
}

/**
 * The post window the agentic preload will actually run with. Every place a
 * window can be set is read: env(1) assignments in options.args, options.env,
 * every env_by_project overlay (the project is unknown at load, so the widest
 * wins), and the inherited worker environment. The inherited environment is
 * only known at dispatch time (`inheritedEnv`); at config load a seat whose
 * window could come from it, because it neither launches through `env -i` nor
 * pins the window in an assignment or options.env, is refused. The spawn
 * layers are merged with the adapter's own helper: only `unsetEnv` removes the
 * window (from every layer); `unset_env` is ignored by stdio-acp and so has
 * no effect here.
 */
export function resolveAgenticPostWindow(
  options: Record<string, unknown>,
  inheritedEnv?: Readonly<Record<string, string | undefined>>,
): WindowResolution {
  const fromLaunch = windowFromLaunch(options);
  if (fromLaunch !== undefined) return fromLaunch;
  // The spawn environment reaches the child. The project is unknown at load,
  // so every possible spawn (no overlay, or each overlay) is a candidate.
  const unset = stdioAcpUnsetEnv(options);
  const candidates = [undefined, ...projectOverlays(options)].map((overlay) =>
    spawnWindow(options, unset, inheritedEnv, overlay),
  );
  let windowMs = 0;
  for (const candidate of candidates) {
    if (!candidate.ok) return candidate;
    windowMs = Math.max(windowMs, candidate.windowMs);
  }
  return { ok: true, windowMs };
}

export function evaluateAgenticSettleRule(
  seat: AgenticSettleInput,
  inheritedEnv?: Readonly<Record<string, string | undefined>>,
): AgenticSettleVerdict {
  if (seat.read_policy !== "deny_sensitive") return { ok: true, applies: false };
  const options = (seat.options ?? {}) as Record<string, unknown>;
  const wallClockMs = seat.max_wall_clock_ms;
  if (wallClockMs === undefined) {
    return {
      ok: false,
      path: ["max_wall_clock_ms"],
      message:
        "read_policy seats must declare max_wall_clock_ms so the settle-before-kill rule can be checked",
    };
  }
  const window = resolveAgenticPostWindow(options, inheritedEnv);
  if (!window.ok) return window;
  const { windowMs } = window;
  const configuredTimeout = options["requestTimeoutMs"];
  const requestTimeoutMs =
    typeof configuredTimeout === "number" ? configuredTimeout : AGENTIC_DEFAULT_REQUEST_TIMEOUT_MS;
  const settleMs = windowMs + requestTimeoutMs + AGENTIC_SETTLE_MARGIN_MS;
  if (settleMs >= wallClockMs) {
    return {
      ok: false,
      path: ["max_wall_clock_ms"],
      message: `settle-before-kill: post window ${String(windowMs)} ms + request timeout ${String(requestTimeoutMs)} ms + ${String(AGENTIC_SETTLE_MARGIN_MS)} ms margin = ${String(settleMs)} ms must be below max_wall_clock_ms ${String(wallClockMs)} ms`,
    };
  }
  return { ok: true, applies: true, windowMs, requestTimeoutMs, wallClockMs };
}

/** superRefine hook shared by the daemon and worker agent schemas. */
export function refineAgenticSettleRule(seat: AgenticSettleInput, ctx: z.RefinementCtx): void {
  const verdict = evaluateAgenticSettleRule(seat);
  if (verdict.ok) return;
  ctx.addIssue({ code: "custom", path: verdict.path, message: verdict.message });
}
