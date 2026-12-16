export type ScopedRole = "executor" | "reviewer" | "planner";

export interface ScopedSeat {
  provider: string;
  index: number | undefined;
  role: ScopedRole;
}

// One shared grammar for every included seat name: the role token sits
// directly before -acp, and a sibling seat carries its ordinal as the last
// segment before the role (included-openai-2-executor-acp).
const pattern = /^included-([a-z0-9]+(?:-[a-z0-9]+)*)-(executor|reviewer|planner)-acp$/;
const ordinal = /^[1-9]\d*$/;

export function parseScopedSeat(name: string): ScopedSeat | undefined {
  const match = pattern.exec(name);
  const middle = match?.[1];
  const role = match?.[2];
  if (middle === undefined || role === undefined) return undefined;
  const parts = middle.split("-");
  const last = parts.at(-1);
  if (parts.length > 1 && last !== undefined && ordinal.test(last))
    return {
      provider: parts.slice(0, -1).join("-"),
      index: Number(last),
      role: role as ScopedRole,
    };
  return { provider: middle, index: undefined, role: role as ScopedRole };
}

export function scopedSeatName(provider: string, role: ScopedRole, seatIndex?: number): string {
  return (
    "included-" +
    provider +
    (seatIndex === undefined ? "" : "-" + String(seatIndex)) +
    "-" +
    role +
    "-acp"
  );
}
