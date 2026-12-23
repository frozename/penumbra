import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const marker = "PENUMBRA_WORK_";
// Caps for one scoped job. The CLI enforces the same values when it writes permits.
export const permitHorizonMs = 600000;
export const maxTurns = 12;
export const maxPrompt = 85000;
// The first 12 hex characters of sha256(handoff id), supplied by the CLI per handoff.
const nonceShape = /^[a-f0-9]{12}$/;
export const withNonce = (prompt: string, nonce: string) => prompt + "\n[handoff:" + nonce + "]";
export function sessionGate(root: string, project: string, seat: string) {
  let dir = "",
    until = 0,
    limit = 0,
    index = 0,
    prompt = "",
    nonce = "",
    pending = false,
    sent = false;
  async function permit() {
    const path = join(dir, "permit-" + index);
    const deadline = Math.min(until || Infinity, Date.now() + 30000);
    while (Date.now() < deadline && existsSync(dir)) {
      if (existsSync(join(dir, "stop"))) return false;
      if (existsSync(path)) {
        const p = JSON.parse(readFileSync(path, "utf8"));
        if (
          p.project !== project ||
          p.seat !== seat ||
          !Number.isSafeInteger(p.until) ||
          p.until <= Date.now() ||
          p.until > Date.now() + permitHorizonMs ||
          !Number.isInteger(p.limit) ||
          p.limit < 2 ||
          p.limit > maxTurns ||
          typeof p.prompt !== "string" ||
          !p.prompt ||
          typeof p.nonce !== "string" ||
          !nonceShape.test(p.nonce) ||
          withNonce(p.prompt, p.nonce).length > maxPrompt ||
          (index > 0 && (limit !== p.limit || until !== p.until || nonce !== p.nonce))
        )
          return false;
        try {
          writeFileSync(join(dir, "claim-" + index), "", { flag: "wx", mode: 0o600 });
        } catch {
          return false;
        }
        until = p.until;
        limit = p.limit;
        nonce = p.nonce;
        // The nonce line ends the message; the exact-prompt check covers it.
        prompt = withNonce(p.prompt, p.nonce);
        pending = true;
        return true;
      }
      await Bun.sleep(100);
    }
    return false;
  }
  return {
    async open(text: string) {
      if (dir || !/^PENUMBRA_WORK_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(text))
        return false;
      dir = join(root, text.slice(marker.length));
      return await permit();
    },
    current: () => prompt,
    take(text: string) {
      if (
        !pending ||
        text !== prompt ||
        Date.now() >= until ||
        !existsSync(dir) ||
        existsSync(join(dir, "stop"))
      )
        return false;
      pending = false;
      sent = true;
      return true;
    },
    async complete(text: string) {
      if (
        !sent ||
        Date.now() >= until ||
        !text ||
        Buffer.byteLength(text) > 32000 ||
        !existsSync(dir)
      )
        return false;
      sent = false;
      const file = join(dir, "answer-" + index);
      writeFileSync(file + ".tmp", text, { flag: "wx", mode: 0o600 });
      renameSync(file + ".tmp", file);
      index++;
      return index < limit && (await permit());
    },
  };
}
