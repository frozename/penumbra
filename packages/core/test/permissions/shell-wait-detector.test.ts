import {
  shellArgvHasDeliberateWait as shellArgvHasDeliberateWaitFromIndex,
  shellCommandHasDeliberateWait as shellCommandHasDeliberateWaitFromIndex,
} from "@penumbra/core";
import { describe, expect, test } from "bun:test";

import {
  shellArgvHasDeliberateWait,
  shellCommandHasDeliberateWait,
} from "@src/permissions/shell-wait-detector.js";

describe("shellCommandHasDeliberateWait", () => {
  test.each([
    ["sleep 0; grep foo bar", false],
    ["sleep 0.01 && rg x", false],
    ["true || sleep 5; grep foo bar", false],
    ["wait; grep foo bar", false],
    ["grep -rn -- --watch src", false],
    ["rg -- --watch packages", false],
    ["rg -e --watch packages", false],
    ["jest --regexp --watch", false],
    ["bun x -e --watch", false],
    ["grep -rn wait src", false],
    ['rg "sleep"', false],
    ["sleep $PENUMBRA_DELAY; gh pr checks 1", false],
    ["x || y; sleep 30; gh pr checks 1", true],
    ["sleep 30; gh pr checks 1", true],
    ["gh run watch 1", true],
    ["gh pr checks 1 --watch", true],
    ["until gh pr checks 1; do sleep 20; done", true],
    ["while ps -p 123; do sleep 10; done", true],
    ["tail -f log", true],
    ["sleep 1m; gh run view 1", true],
  ])("%s", (command, expected) => {
    expect(shellCommandHasDeliberateWait(command)).toBe(expected);
  });

  test.each([
    ["env", "remove env unwrapping", "env sleep 30; gh pr checks 1"],
    ["nohup", "remove nohup unwrapping", "nohup sleep 30; gh pr checks 1"],
    ["nice", "remove nice unwrapping", "nice sleep 30; gh pr checks 1"],
    ["stdbuf", "remove stdbuf unwrapping", "stdbuf -oL sleep 30; gh pr checks 1"],
  ])("counts a long wait through %s and kills the %s mutation", (_wrapper, _mutation, command) => {
    expect(shellCommandHasDeliberateWait(command)).toBe(true);
  });

  test.each([
    ["env", "count short env-wrapped sleeps", "env sleep 0; grep foo"],
    ["nohup", "count short nohup-wrapped sleeps", "nohup sleep 0; grep foo"],
    ["nice", "count short nice-wrapped sleeps", "nice sleep 0; grep foo"],
    ["stdbuf", "count short stdbuf-wrapped sleeps", "stdbuf -oL sleep 0; grep foo"],
  ])(
    "does not treat a short sleep through %s as a wait and kills the %s mutation",
    (_wrapper, _mutation, command) => {
      expect(shellCommandHasDeliberateWait(command)).toBe(false);
    },
  );

  test("exports the deliberate wait detector from the package index", () => {
    expect(shellCommandHasDeliberateWaitFromIndex("sleep 30")).toBe(true);
    expect(shellArgvHasDeliberateWaitFromIndex(["sleep", "30"])).toBe(true);
  });

  test("argv probes apply the same sleep, wait, and watch boundaries", () => {
    expect(shellArgvHasDeliberateWait(["sleep", "4.999"])).toBe(false);
    expect(shellArgvHasDeliberateWait(["sleep", "5"])).toBe(true);
    expect(shellArgvHasDeliberateWait(["sleep", "0.1m"])).toBe(true);
    expect(shellArgvHasDeliberateWait(["sleep", "1h"])).toBe(true);
    expect(shellArgvHasDeliberateWait(["sleep", "next"])).toBe(false);
    expect(shellArgvHasDeliberateWait(["wait"])).toBe(false);
    expect(shellArgvHasDeliberateWait(["wait", "%1"])).toBe(true);
    expect(shellArgvHasDeliberateWait(["npm", "run", "test", "--watch"])).toBe(true);
    expect(shellArgvHasDeliberateWait(["npm", "run", "test", "--", "--watch"])).toBe(false);
    expect(shellArgvHasDeliberateWait(["git", "grep", "--watch"])).toBe(false);
  });
});
