import type { RemoteHeavyClass } from "./testhost-executor.js";

export type TesthostVerdict = { ran: false; reason: string } | { ran: true; timedOut: boolean };
export const TESTHOST_USAGE_EXIT = 64;
export const TESTHOST_NOT_RUN_EXIT = 75;
const ANY_DOCUMENTED_CHECK_EXIT_CODES: ReadonlySet<number> = new Set([0, 1, 2]);
const DOCUMENTED_CHECK_EXIT_CODES: Record<RemoteHeavyClass, ReadonlySet<number>> = {
  test: new Set([0, 1]),
  typecheck: new Set([0, 1, 2]),
  lint: new Set([0, 1, 2]),
};
const PYTHON_OPEN_FAILURE_RE =
  /python(?:\d(?:\.\d+)?)?(?:\.exe)?: can't open file .*\[Errno (?:1|2|13)\]/i;
// Interpreter-level startup failures printed before any client code runs, e.g. a
// macOS TCC denial while Python initializes its import system or reads its cwd.
const PYTHON_FATAL_STARTUP_RE =
  /^(?:Fatal Python error: |(?:PermissionError|OSError): \[Errno (?:1|13)\] )/;
const PYTHON_TRACEBACK_PREFIX = "Traceback (most recent call last):";
const PYTHON_FRAME_RE = /^ {2}File "([^"\r\n]+)", line \d+, in /;
const TESTHOST_SCRIPT_PATH_RE = /(?:^|[/\\])testhost-run(?:\.py)?$/;
const PYTHON_STARTUP_WINDOW_CHARS = 2048;

// Python 3.13+ colors tracebacks when FORCE_COLOR is set (it is forwarded), even under -I.
const ANSI_SGR_RE = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;]*m`, "g");
const PYTHON_EXCEPTION_LINE_RE = /^[A-Za-z_][\w.]*(?::(?: .*)?)?$/;

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI_SGR_RE, "");
}

function isTracebackTailLine(line: string): boolean {
  return (
    line.trim().length === 0 ||
    /^\s/.test(line) ||
    line.startsWith("testhost-run:") ||
    PYTHON_EXCEPTION_LINE_RE.test(line)
  );
}

function startupLines(text: string): string[] {
  return text
    .slice(0, PYTHON_STARTUP_WINDOW_CHARS)
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim().length > 0 &&
        !line.startsWith("testhost-run:") &&
        !/^python\d*: warning: confstr\(\) failed with code \d+: couldn't get path of DARWIN_USER_TEMP_DIR; using \/tmp instead$/.test(
          line,
        ),
    );
}

function pythonOpenFailureAtStartup(text: string): boolean {
  const first = startupLines(text)[0];
  if (first === undefined) return false;
  return PYTHON_OPEN_FAILURE_RE.test(first) || PYTHON_FATAL_STARTUP_RE.test(first);
}

function tracebackFrames(block: readonly string[]): string[] {
  const frames: string[] = [];
  for (const line of block) {
    const frame = PYTHON_FRAME_RE.exec(line);
    if (frame?.[1] !== undefined) frames.push(frame[1]);
  }
  return frames;
}

function pythonInterpreterStartupTraceback(block: readonly string[]): boolean {
  if (!block.some((line) => /^(?:PermissionError|OSError): /.test(line))) return false;
  const frames = tracebackFrames(block);
  return frames.length > 0 && frames.every((frame) => frame.startsWith("<frozen "));
}

/**
 * Only the client's own failure is classified: an interpreter startup traceback that opens
 * the output (frozen bootstrap frames only, e.g. a macOS TCC PermissionError), or a final
 * traceback whose outermost frame is the testhost-run script itself. A traceback printed
 * by the remote check is check output and leaves the documented exit-code semantics intact.
 */
function pythonClientTracebackFailure(text: string): "spawn_failed" | "client_crashed" | null {
  const startup = startupLines(text);
  if (
    startup[0]?.startsWith(PYTHON_TRACEBACK_PREFIX) === true &&
    pythonInterpreterStartupTraceback(startup)
  ) {
    return "spawn_failed";
  }
  const lines = text.split(/\r?\n/);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]?.startsWith(PYTHON_TRACEBACK_PREFIX) === true) {
      last = i;
      break;
    }
  }
  if (last < 0) return null;
  const block = lines.slice(last);
  // The client's own crash ends the output. A traceback followed by unindented,
  // non-exception lines (e.g. a remote `bun test` summary after a nested testhost-run
  // child crashed) is check output.
  if (!block.slice(1).every(isTracebackTailLine)) return null;
  const outermost = tracebackFrames(block)[0];
  return outermost !== undefined && TESTHOST_SCRIPT_PATH_RE.test(outermost)
    ? "client_crashed"
    : null;
}

function unexpectedExit(exitCode: number): TesthostVerdict {
  return { ran: false, reason: `unexpected_exit:${String(exitCode)}` };
}

function interpretNotRunExit(stderrOrCombined: string, markerStderr: string): TesthostVerdict {
  const defer = /^testhost-run: DEFER (.*)$/m.exec(stderrOrCombined);
  if (defer?.[1] !== undefined) return { ran: false, reason: `defer:${defer[1].trim()}` };
  if (/^testhost-run: heavy-job lock .* not acquired/m.test(stderrOrCombined)) {
    return { ran: false, reason: "lock_not_acquired" };
  }
  const sandboxDefer = /^llamactl sandbox: DEFER (\S(?:.*\S)?)\r?$/m.exec(markerStderr);
  if (sandboxDefer?.[1] !== undefined) return { ran: false, reason: `defer:${sandboxDefer[1]}` };
  return { ran: false, reason: "not_run" };
}

function interpretClientFailure(
  exitCode: number,
  stderrOrCombined: string,
): TesthostVerdict | null {
  if (pythonOpenFailureAtStartup(stderrOrCombined)) {
    return { ran: false, reason: "spawn_failed" };
  }
  const tracebackFailure = pythonClientTracebackFailure(stderrOrCombined);
  if (tracebackFailure !== null) return { ran: false, reason: tracebackFailure };
  if (exitCode === 127 && stderrOrCombined.length === 0) {
    return { ran: false, reason: "spawn_failed" };
  }
  return null;
}

function interpretTimeoutExit(
  exitCode: number,
  stderrOrCombined: string,
  markerStderr: string,
): TesthostVerdict | null {
  if (exitCode !== 124) return null;
  return /^testhost-exec: \S+ timed out after/m.test(stderrOrCombined) ||
    /^sandbox-exec: \S+ timed out after \d+(?:\.\d+)?s\r?$/m.test(markerStderr)
    ? { ran: true, timedOut: true }
    : unexpectedExit(exitCode);
}

export function interpretTesthostExit(
  exitCode: number,
  rawStderrOrCombined: string,
  jobClass?: RemoteHeavyClass,
  rawMarkerStderr = rawStderrOrCombined,
): TesthostVerdict {
  const stderrOrCombined = stripAnsi(rawStderrOrCombined);
  const markerStderr = stripAnsi(rawMarkerStderr);
  if (exitCode === TESTHOST_NOT_RUN_EXIT)
    return interpretNotRunExit(stderrOrCombined, markerStderr);
  if (exitCode === TESTHOST_USAGE_EXIT) return { ran: false, reason: "usage" };
  const clientFailure = interpretClientFailure(exitCode, stderrOrCombined);
  if (clientFailure !== null) return clientFailure;
  const timeout = interpretTimeoutExit(exitCode, stderrOrCombined, markerStderr);
  if (timeout !== null) return timeout;
  const documented =
    jobClass === undefined
      ? ANY_DOCUMENTED_CHECK_EXIT_CODES
      : DOCUMENTED_CHECK_EXIT_CODES[jobClass];
  if (!documented.has(exitCode)) return unexpectedExit(exitCode);
  return { ran: true, timedOut: false };
}
