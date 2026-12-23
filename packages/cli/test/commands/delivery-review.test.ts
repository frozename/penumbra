import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLoop, parseWork } from "@src/commands/chain-work.js";
import { reviewCandidate } from "@src/commands/delivery-review.js";

const diff =
  "diff --git a/change.ts b/change.ts\n--- /dev/null\n+++ b/change.ts\n@@ -0,0 +1 @@\n+export const total = 2;\n";
const context = "export const size = 1;";
const digest = createHash("sha256").update(diff).digest("hex");
const agent = "included-openai-reviewer-acp";
const job = {
  agent,
  project_id: "demo",
  base: "a".repeat(40),
  instruction: "Check consistency.",
};
const files = new Map([
  ["diff-1.md", diff],
  ["context-1.md", context],
]);
const read = (file: string): string => JSON.stringify({ op: "read", file });
const finish = (summary: string): string => JSON.stringify({ op: "finish", summary });
const approved = "approve " + digest + " diff-1.md line 5 doubles the fixed size in context-1.md.";
const loop = (): ReturnType<typeof createLoop> =>
  createLoop(
    parseWork({ ...job, files: [...files.keys()], maxTurns: 3 }),
    files,
    () => false,
    true,
    true,
  );

test("review requires each complete file before a verdict, without searches or offset reads", () => {
  for (const action of [
    JSON.stringify({ op: "search", query: "export" }),
    JSON.stringify({ op: "read", file: "diff-1.md", start: 2 }),
    read("context-1.md"),
  ]) {
    expect(() => loop().step(action)).toThrow();
  }
  const r = loop();
  r.step(read("diff-1.md"));
  expect(r.prompt()).not.toContain('"op":"finish"');
  expect(() => r.step(finish(approved))).toThrow();
});

const input = { ...job, diff, digest, context };
function review(
  answers: string[],
  value = input,
  recipient = agent,
  returnedID = "handoff",
): ReturnType<typeof reviewCandidate> {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  const linked: string[] = [];
  return reviewCandidate(dir, value, (id) => linked.push(id), {
    directory: () => dir,
    dispatcher: (_root, j, role, tick, link) => {
      expect(role).toBe("reviewer");
      expect(j.agent).toBe(agent);
      return Promise.resolve((marker, pin) => {
        expect(pin).toBe(agent);
        link?.("handoff");
        const path = join(dir, marker.slice("PENUMBRA_WORK_".length));
        tick?.("dispatched", "handoff");
        for (const [index, answer] of answers.entries()) {
          const permit = JSON.parse(
            readFileSync(join(path, "permit-" + String(index)), "utf8"),
          ) as { prompt: string };
          if (index === 0) expect(permit.prompt).not.toContain("export const total");
          if (index === 1) expect(permit.prompt).toContain("export const total");
          if (index === 2) expect(permit.prompt).toContain("export const size");
          if (index === 3) expect(permit.prompt).toContain("final context");
          writeFileSync(join(path, "claim-" + String(index)), "");
          writeFileSync(join(path, "answer-" + String(index)), answer);
          tick?.(index === answers.length - 1 ? "completed" : "running", "handoff");
        }
        expect(linked).toEqual(["handoff"]);
        return Promise.resolve({
          agent: recipient,
          handoff_id: returnedID,
          text: "untrusted fallback",
        });
      });
    },
  }).finally(() => {
    try {
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
const reads = [read("diff-1.md"), read("context-1.md")];
test("full review binds a positive verdict or request for revision to the actual session and diff", async () => {
  for (const verdict of ["approve", "revise"] as const) {
    const answer = approved.replace("approve", verdict);
    expect(await review([...reads, finish(answer)])).toEqual({
      agent,
      handoff_id: "handoff",
      digest,
      verdict,
      reason: answer.split(" ").slice(2).join(" "),
    });
  }
});
test("unread context, wrong handoff, executor responses and untrusted summary fields cannot approve", async () => {
  const answers = [...reads, finish(approved)];
  await rejects(review([reads[0]!, finish(approved)]), /Incomplete review/);
  await rejects(review(answers, input, "included-openai-executor-acp"), /Unverified session/);
  await rejects(review(answers, input, agent, "other"), /Unverified session/);
  for (const answer of [
    finish(approved.replace(digest, "c".repeat(64))),
    finish("approve"),
    finish(approved + " revise"),
    finish(approved.replace("line 5", "line 500")),
    finish(approved.replace("line 5", "line 3")),
    finish(approved.replace("approve", "maybe")),
    finish("approve " + digest + " no evidence here"),
    JSON.stringify({ op: "finish", summary: approved, command: "push" }),
    '{"op":"finish","summary":"revise","summary":' + JSON.stringify(approved) + "}",
    JSON.stringify({ op: "test", code: approved }),
  ])
    await rejects(review([...reads, answer]), /verdict|review|action/i);
});
test("misbound, excluded or too large source is refused before dispatch", async () => {
  for (const value of [
    { ...input, agent: "included-openai-executor-acp" },
    { ...input, agent: "included-x-reviewer-acp" },
    { ...input, diff: diff + "changed" },
    { ...input, context: "" },
    { ...input, context: "x".repeat(48000) },
    { ...input, context: "x".repeat(12100) },
    { ...input, context: "Authorization: withheld" },
    { ...input, context: "const name='sample@example.invalid'" },
    { ...input, instruction: "client_secret = withheld" },
    { ...input, context: "\n".repeat(900) + "x" },
  ])
    await rejects(review([], value), /review|excluded/i);
});

test("a second context part must be inspected including its last line", async () => {
  const value = { ...input, context: context + "\n".repeat(180) + "final context" };
  await rejects(review([...reads, finish(approved)], value), /Incomplete review/);
  const receipt = await review([...reads, read("context-2.md"), finish(approved)], value);
  expect(receipt.verdict).toBe("approve");
});
