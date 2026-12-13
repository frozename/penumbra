import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const marker = "PENUMBRA_WORK_";
export function sessionGate(root: string, project: string, seat: string) {
  let dir = "",
    until = 0,
    limit = 0,
    index = 0,
    prompt = "",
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
          p.until > Date.now() + 180000 ||
          !Number.isInteger(p.limit) ||
          p.limit < 2 ||
          p.limit > 6 ||
          typeof p.prompt !== "string" ||
          !p.prompt ||
          p.prompt.length > 85000 ||
          (index > 0 && (limit !== p.limit || until !== p.until))
        )
          return false;
        try {
          writeFileSync(join(dir, "claim-" + index), "", { flag: "wx", mode: 0o600 });
        } catch {
          return false;
        }
        until = p.until;
        limit = p.limit;
        prompt = p.prompt;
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
