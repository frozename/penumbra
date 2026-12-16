export type ScopedRole = "executor" | "reviewer" | "planner";

export interface ScopedSeat {
  provider: string;
  index: number | undefined;
  role: ScopedRole;
}

// The only providers whose seats may carry a sibling ordinal.
export const deliveryProviders = new Set(["openai", "anthropic"]);

// One shared grammar for every included seat name: the role token sits
// directly before -acp, and a sibling seat carries its ordinal as the last
// segment before the role (included-openai-2-executor-acp). A sibling ordinal
// is accepted only for a delivery provider and only from 2 up; for any other
// provider a trailing number stays part of the provider name, so
// included-acme-4-executor-acp is the seat "acme-4", never provider "acme"
// at index 4.
const pattern = /^included-([a-z0-9]+(?:-[a-z0-9]+)*)-(executor|reviewer|planner)-acp$/;
const ordinal = /^[1-9]\d*$/;

export function parseScopedSeat(name: string): ScopedSeat | undefined {
  const match = pattern.exec(name);
  const middle = match?.[1];
  const role = match?.[2];
  if (middle === undefined || role === undefined) return undefined;
  const parts = middle.split("-");
  const last = parts.at(-1);
  if (parts.length > 1 && last !== undefined && ordinal.test(last)) {
    const provider = parts.slice(0, -1).join("-");
    if (deliveryProviders.has(provider)) {
      const index = Number(last);
      return index >= 2 ? { provider, index, role: role as ScopedRole } : undefined;
    }
  }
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
