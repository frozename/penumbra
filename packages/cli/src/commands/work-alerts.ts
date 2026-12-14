type AlertRow = { id: string; agent: string; state: string; updated: number };

function conflictingSeats(rows: readonly AlertRow[], now: number): string[] {
  const WINDOW_MS = 600000;
  const LIMIT = 2;
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!["refused", "unconfirmed"].includes(row.state)) continue;
    const valid = Number.isSafeInteger(row.updated) && row.updated >= 0 && row.updated <= now;
    if (!valid || now - row.updated < WINDOW_MS)
      counts.set(row.agent, (counts.get(row.agent) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count > LIMIT)
    .map(([agent]) => `conflicting-dispatch:${agent}`);
}

export function workAlerts(rows: readonly AlertRow[], now: number): string[] {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("workAlerts: invalid now");
  }
  const RUNNING_IDLE_MS = 300000;
  const PENDING_IDLE_MS = 900000;
  const out: string[] = [];
  for (const row of rows) {
    const id = row.id;
    const state = row.state;
    const updated = row.updated;
    if (["unconfirmed", "blocked"].includes(state)) {
      out.push(id);
      continue;
    }
    if (!["running", "pending"].includes(state)) {
      continue;
    }
    const valid = Number.isSafeInteger(updated) && updated >= 0 && updated <= now;
    const idleLimit = state === "running" ? RUNNING_IDLE_MS : PENDING_IDLE_MS;
    if (!valid || now - updated >= idleLimit) {
      out.push(id);
    }
  }
  return [...out, ...conflictingSeats(rows, now)];
}
