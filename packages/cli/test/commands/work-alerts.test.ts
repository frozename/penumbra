import { expect, test } from "bun:test";

import { workAlerts } from "@src/commands/work-alerts.js";

const WINDOW = 600000;
const now = 10 * WINDOW;
const refused = (
  id: string,
  agent: string,
  updated: number,
): { id: string; agent: string; state: string; updated: number } => ({
  id,
  agent,
  state: "refused",
  updated,
});

test("more than two refused or unconfirmed dispatches on one seat within ten minutes alerts once", () => {
  const rows = [
    refused("r1", "seat-a", now - 1000),
    { id: "u1", agent: "seat-a", state: "unconfirmed", updated: now - 2000 },
    refused("r2", "seat-a", now - 3000),
    refused("r3", "seat-a", now - 4000),
  ];
  expect(workAlerts(rows, now)).toEqual(["u1", "conflicting-dispatch:seat-a"]);
});

test("exactly two conflicting dispatches on a seat stay below the threshold", () => {
  const rows = [refused("r1", "seat-a", now - 1000), refused("r2", "seat-a", now - 2000)];
  expect(workAlerts(rows, now)).toEqual([]);
});

test("dispatches are counted per seat, not across seats", () => {
  const rows = [
    refused("r1", "seat-a", now - 1000),
    refused("r2", "seat-a", now - 2000),
    refused("r3", "seat-b", now - 3000),
    refused("r4", "seat-b", now - 4000),
  ];
  expect(workAlerts(rows, now)).toEqual([]);
});

test("a dispatch exactly ten minutes old falls outside the window", () => {
  const rows = [
    refused("r1", "seat-a", now - 1000),
    refused("r2", "seat-a", now - WINDOW + 1),
    refused("r3", "seat-a", now - WINDOW),
  ];
  expect(workAlerts(rows, now)).toEqual([]);
  expect(workAlerts(rows, now - 1)).toEqual(["conflicting-dispatch:seat-a"]);
});

test("completed and pending work never counts as a conflicting dispatch", () => {
  const rows = [
    refused("r1", "seat-a", now - 1000),
    refused("r2", "seat-a", now - 2000),
    { id: "c1", agent: "seat-a", state: "completed", updated: now - 3000 },
    { id: "p1", agent: "seat-a", state: "pending", updated: now - 4000 },
  ];
  expect(workAlerts(rows, now)).toEqual([]);
});

test("a refused dispatch with an anomalous clock counts inside the window", () => {
  const rows = [
    refused("r1", "seat-a", now - 1000),
    refused("r2", "seat-a", now + 5000),
    refused("r3", "seat-a", Number.NaN),
  ];
  expect(workAlerts(rows, now)).toEqual(["conflicting-dispatch:seat-a"]);
});
