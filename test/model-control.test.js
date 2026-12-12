import assert from "node:assert/strict";
import test from "node:test";

import {
  effortIndexFromSlider,
  resolveEffortIndex,
  sliderValueForEffort,
} from "../mods/agent-chat/model-control.js";

test("slider values map to the nearest effort stop and back", () => {
  for (const count of [2, 3, 5, 6]) {
    for (let index = 0; index < count; index++) {
      assert.equal(effortIndexFromSlider(sliderValueForEffort(index, count), count), index);
    }
  }
  assert.equal(effortIndexFromSlider(0, 0), -1);
  assert.equal(effortIndexFromSlider(80, 1), 0);
  // A value between two stops snaps to the closer one.
  assert.equal(effortIndexFromSlider(30, 3), 1);
  assert.equal(effortIndexFromSlider(20, 3), 0);
  // Out-of-range values are clamped.
  assert.equal(effortIndexFromSlider(-10, 3), 0);
  assert.equal(effortIndexFromSlider(140, 3), 2);
  assert.equal(sliderValueForEffort(99, 3), 100);
});

test("a known effort resolves to its stop, unknown ones to a sane fallback", () => {
  const ids = ["low", "medium", "high", "xhigh", "max"];
  assert.equal(resolveEffortIndex(ids, "high"), 2);
  assert.equal(resolveEffortIndex(ids, "HIGH"), 2);
  assert.equal(resolveEffortIndex(ids, "ultra"), 1);
  assert.equal(resolveEffortIndex(ids, null), 1);
  // The default alias wins over medium when the effort is unknown.
  assert.equal(resolveEffortIndex(["default", "low", "high"], null), 0);
  assert.equal(resolveEffortIndex(["default", "low", "high"], "high"), 2);
  // Without medium, the middle of the scale stands in.
  assert.equal(resolveEffortIndex(["a", "b", "c", "d"], "zzz"), 1);
  assert.equal(resolveEffortIndex([], "high"), -1);
});
