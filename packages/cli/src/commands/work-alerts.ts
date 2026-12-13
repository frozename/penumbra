export function workAlerts(
  rows: readonly { id: string; state: string; updated: number }[],
  now: number,
): string[] {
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
    if (state === "unconfirmed" || state === "blocked") {
      out.push(id);
      continue;
    }
    if (state !== "running" && state !== "pending") {
      continue;
    }
    const valid = Number.isSafeInteger(updated) && updated >= 0 && updated <= now;
    if (!valid) {
      out.push(id);
      continue;
    }
    const idleLimit = state === "running" ? RUNNING_IDLE_MS : PENDING_IDLE_MS;
    if (now - updated >= idleLimit) {
      out.push(id);
    }
  }
  return out;
}
