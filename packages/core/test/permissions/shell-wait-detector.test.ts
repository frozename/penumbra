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
