import { expect, mock, test } from "bun:test";
import { ZodError } from "zod";

import type { DaemonClient } from "@src/daemon-client.js";
import { memoryCuratorPatternsAddHandler } from "@src/tools/memory-curator-patterns-add.js";
import { memoryCuratorPatternsApproveHandler } from "@src/tools/memory-curator-patterns-approve.js";
import { memoryCuratorPatternsDisableHandler } from "@src/tools/memory-curator-patterns-disable.js";
import { memoryCuratorPatternsListHandler } from "@src/tools/memory-curator-patterns-list.js";

import { fakeDaemon } from "../helpers.js";

test("pattern listing leaves the default to the daemon and forwards explicit filters", async () => {
  const getCuratorPatterns = mock<DaemonClient["getCuratorPatterns"]>(() =>
    Promise.resolve({ patterns: [] }),
  );
  const list = memoryCuratorPatternsListHandler(fakeDaemon({ getCuratorPatterns }));
  const result = await list(undefined);
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({ patterns: [] });
  await list({ status: "queued" });
  await list({ status: "all" });
  expect(getCuratorPatterns.mock.calls).toEqual([
    [{}],
    [{ status: "queued" }],
    [{ status: "all" }],
  ]);
});

test("a pattern proposal forwards attribution and strips caller-supplied approval state", async () => {
  const postCuratorPatterns = mock<DaemonClient["postCuratorPatterns"]>(() =>
    Promise.resolve({ pattern_id: "p1" }),
  );
  const add = memoryCuratorPatternsAddHandler(fakeDaemon({ postCuratorPatterns }));
  const proposal = { pattern: "note", reason: "duplicate", proposed_by: "reviewer" };
  await add({ ...proposal, status: "approved" });
  expect(postCuratorPatterns.mock.calls).toEqual([[proposal]]);
});

test("approve and disable route only their own pattern IDs", async () => {
  const approve = mock<DaemonClient["postCuratorPatternApprove"]>(() => Promise.resolve({}));
  const disable = mock<DaemonClient["postCuratorPatternDisable"]>(() => Promise.resolve({}));
  const daemon = fakeDaemon({
    postCuratorPatternApprove: approve,
    postCuratorPatternDisable: disable,
  });
  await memoryCuratorPatternsApproveHandler(daemon)({ pattern_id: "p1" });
  await memoryCuratorPatternsDisableHandler(daemon)({ pattern_id: "p2" });
  expect(approve.mock.calls).toEqual([[{ pattern_id: "p1" }]]);
  expect(disable.mock.calls).toEqual([[{ pattern_id: "p2" }]]);
});

test("invalid pattern inputs fail validation before any daemon request", async () => {
  const request = mock(() => Promise.resolve({}));
  const daemon = fakeDaemon({
    postCuratorPatterns: request,
    getCuratorPatterns: request,
    postCuratorPatternApprove: request,
    postCuratorPatternDisable: request,
  });
  for (const result of [
    memoryCuratorPatternsListHandler(daemon)({ status: "unknown" }),
    memoryCuratorPatternsAddHandler(daemon)({ pattern: "note", reason: "" }),
    memoryCuratorPatternsApproveHandler(daemon)({ pattern_id: "" }),
    memoryCuratorPatternsDisableHandler(daemon)({ pattern_id: "" }),
  ]) {
    expect(await result.catch((error: unknown) => error)).toBeInstanceOf(ZodError);
  }
  expect(request).toHaveBeenCalledTimes(0);
});
