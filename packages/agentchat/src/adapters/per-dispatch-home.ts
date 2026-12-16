import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DispatchHomeBinding {
  /** Unique per-dispatch home directory; the child's HOME points at it. */
  readonly path: string;
  /** Work directory inside the dispatch home ($HOME/work equivalent). */
  readonly cwd: string;
  /** Removes the dispatch home and everything the child wrote into it. */
  release(): void;
}

/**
 * Opt-in per-dispatch HOME isolation for seats whose child keeps mutable
 * session state under $HOME (the included-inference Pi seats). Each dispatch
 * gets a unique `dispatch-home-*` subdirectory of the seat home root — the
 * parent of the seat's configured cwd (`$HOME/work`) — provisioned with the
 * empty `work`, `profile` and `sessions` directories the seat launcher
 * expects, and removed when the dispatch ends.
 */
export function createPerDispatchHome(seatCwd: string): DispatchHomeBinding {
  const path = mkdtempSync(join(dirname(seatCwd), "dispatch-home-"));
  for (const name of ["work", "profile", "sessions"]) {
    mkdirSync(join(path, name), { mode: 0o700 });
  }
  return {
    path,
    cwd: join(path, "work"),
    release(): void {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/**
 * Applies the opt-in binding to a dispatch: points `env.HOME` at the fresh
 * dispatch home, records it on `state` for end-of-dispatch cleanup, and
 * returns the spawn cwd. Returns the seat cwd untouched when disabled.
 */
export function applyDispatchHome(
  enabled: boolean | undefined,
  seatCwd: string,
  env: Record<string, string>,
  state: { dispatchHome: DispatchHomeBinding | null },
): string {
  if (enabled !== true) {
    return seatCwd;
  }
  const home = createPerDispatchHome(seatCwd);
  state.dispatchHome = home;
  env.HOME = home.path;
  return home.cwd;
}
