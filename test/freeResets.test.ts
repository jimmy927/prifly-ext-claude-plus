import { expect, test } from "bun:test";
import {
  endDay,
  endTime,
  FREE_RESETS_KEY,
  type FreeReset,
  FreeResetsState,
  freeResetsItem,
  lineText,
  tooltipLines,
} from "../freeResets";

// Sat 2026-11-28 22:59 UTC is 23:59 CET.
const SAT = Date.parse("2026-11-28T22:59:00Z");
const NOW = Date.parse("2026-11-26T10:00:00Z");

const grant = (left: number, usableNow = true, endsAt = SAT): FreeReset => ({
  left,
  usableNow,
  endsAt,
});

function live(...entries: [string, FreeReset][]) {
  const state = new FreeResetsState();
  for (const [email, reset] of entries) state.set(email, reset);
  return state.live(NOW);
}

test("the end is said in Stockholm time, CET in winter and CEST in summer", () => {
  expect(endDay(SAT)).toBe("Sat");
  expect(endTime(SAT)).toBe("Sat 28 Nov 23:59 CET");
  // 23:30 UTC on Saturday is already Sunday in Stockholm.
  expect(endDay(Date.parse("2026-11-28T23:30:00Z"))).toBe("Sun");
  expect(endTime(Date.parse("2026-07-04T22:00:00Z"))).toBe("Sun 5 Jul 00:00 CEST");
});

test("one account: its name, its count, and the day it ends", () => {
  expect(lineText(live(["jimmy@example.com", grant(1)]))).toBe("↺ jimmy: 1 free reset · ends Sat");
  expect(lineText(live(["jimmy@example.com", grant(2)]))).toBe("↺ jimmy: 2 free resets · ends Sat");
});

test("several accounts with the same count say each", () => {
  const line = lineText(live(["jimmy@a.com", grant(1)], ["erik@b.com", grant(1)]));
  expect(line).toBe("↺ erik, jimmy: 1 free reset each · ends Sat");
});

test("differing counts are said per account", () => {
  const line = lineText(live(["jimmy@a.com", grant(2)], ["erik@b.com", grant(1)]));
  expect(line).toBe("↺ erik 1, jimmy 2 free resets · ends Sat");
});

test("the line ends on the soonest end, and two accounts with one local part show their emails", () => {
  const later = Date.parse("2026-11-30T22:59:00Z");
  const line = lineText(live(["jimmy@a.com", grant(1, true, later)], ["jimmy@b.com", grant(1)]));
  expect(line).toBe("↺ jimmy@a.com, jimmy@b.com: 1 free reset each · ends Sat");
});

test("the tooltip lists each account: resets left, usable or not, the end in CET", () => {
  expect(tooltipLines(live(["jimmy@a.com", grant(2)], ["erik@b.com", grant(1, false)]))).toEqual([
    "erik@b.com: 1 free reset left, not usable yet, ends Sat 28 Nov 23:59 CET",
    "jimmy@a.com: 2 free resets left, usable now, ends Sat 28 Nov 23:59 CET",
  ]);
});

test("the item has the line, the tooltip, and a tone that says whether one is usable now", () => {
  const state = new FreeResetsState();
  state.set("jimmy@a.com", grant(1, false));
  const item = freeResetsItem(state, NOW);
  expect(item?.key).toBe(FREE_RESETS_KEY);
  expect(item?.label).toBe("↺ jimmy: 1 free reset · ends Sat");
  expect(item?.details).toEqual([
    "jimmy@a.com: 1 free reset left, not usable yet, ends Sat 28 Nov 23:59 CET",
  ]);
  expect(item?.tone).toBe("muted");
  state.set("erik@b.com", grant(1, true));
  expect(freeResetsItem(state, NOW)?.tone).toBe("info");
});

test("no grant, no item", () => {
  const state = new FreeResetsState();
  expect(freeResetsItem(state, NOW)).toBeNull();
  state.set("jimmy@a.com", grant(1));
  state.set("jimmy@a.com", null);
  expect(freeResetsItem(state, NOW)).toBeNull();
  expect(lineText([])).toBe("");
});

test("the last value stays until its end passes; an expired grant is dropped", () => {
  const state = new FreeResetsState();
  state.set("jimmy@a.com", grant(1));
  // A failed read sets nothing: later, the last value is still there.
  expect(state.live(SAT - 1)).toHaveLength(1);
  expect(state.live(SAT)).toEqual([]);
  // Dropped for good, not only hidden at that moment.
  expect(state.live(NOW)).toEqual([]);
});

test("an account whose read says no grant is forgotten while another's value stays", () => {
  const state = new FreeResetsState();
  state.set("jimmy@a.com", grant(1));
  state.set("erik@b.com", grant(1));
  state.set("erik@b.com", null);
  expect(state.live(NOW).map((each) => each.email)).toEqual(["jimmy@a.com"]);
});
