import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkingClock, formatElapsed } from "../mods/agent-chat/working-clock.js";

test("formatElapsed is compact", () => {
  assert.equal(formatElapsed(7_400), "7s");
  assert.equal(formatElapsed(72_000), "1m 12s");
  assert.equal(formatElapsed(65 * 60_000 + 5_000), "1h 05m");
});

test("label counts up while working and falls back before the first sync", () => {
  const clock = new WorkingClock();
  assert.equal(clock.label(0), "Working...");
  clock.sync({ active: true, detail: "", key: "t1" }, 1000);
  assert.equal(clock.label(4000), "Working · 3s");
  clock.sync({ active: true, detail: "npm test", key: "t1" }, 4000);
  assert.equal(clock.label(5000), "Working · npm test · 4s");
});

test("a long step gets its own timer, the first step does not", () => {
  const clock = new WorkingClock();
  clock.sync({ active: true, detail: "Read a.js", key: "t1" }, 0);
  assert.equal(clock.label(30_000), "Working · Read a.js · 30s");
  clock.sync({ active: true, detail: "npm test", key: "t1" }, 30_000);
  assert.equal(clock.label(35_000), "Working · npm test · 35s");
  assert.equal(clock.label(45_000), "Working · npm test · 45s · step 15s");
});

test("going idle or switching terminal restarts the timers", () => {
  const clock = new WorkingClock();
  clock.sync({ active: true, detail: "x", key: "t1" }, 0);
  clock.sync({ active: true, detail: "x", key: "t2" }, 20_000);
  assert.equal(clock.label(21_000), "Working · x · 1s");
  clock.sync({ active: false, detail: "", key: "t2" }, 22_000);
  assert.equal(clock.active, false);
  clock.sync({ active: true, detail: "x", key: "t2" }, 50_000);
  assert.equal(clock.label(51_000), "Working · x · 1s");
});

test("the line redraws while active and exactly once after it stops", () => {
  const clock = new WorkingClock();
  assert.equal(clock.needsRedraw(), false);
  clock.sync({ active: true, detail: "", key: "t1" }, 0);
  assert.equal(clock.needsRedraw(), true);
  assert.equal(clock.needsRedraw(), true);
  clock.sync({ active: false, detail: "", key: "t1" }, 2000);
  assert.equal(clock.needsRedraw(), true);
  assert.equal(clock.needsRedraw(), false);
});
