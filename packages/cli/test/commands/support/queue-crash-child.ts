import { openWorkQueue } from "@src/commands/chain-queue.js";

// Spawned by the crash test: drain commits the dispatch marker before calling
// run, so dying here is the ambiguous window where the daemon may have
// accepted the POST but the handoff id was never linked.
const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: queue-crash-child.ts DIR");
const q = openWorkQueue(dir);
const cap2 = (): number => 2;
const lane = (j: { agent: string }): string => {
  const seat = j.agent.split("-")[1];
  if (seat === undefined) throw new Error("agent has no seat");
  return seat;
};
await q.drain(
  lane,
  () => Promise.resolve(new Set(["included-first-reviewer-acp"])),
  () => {
    process.stderr.write("dispatch accepted\n");
    process.kill(process.pid, "SIGKILL");
    throw new Error("unreachable after SIGKILL");
  },
  undefined,
  undefined,
  undefined,
  cap2,
);
