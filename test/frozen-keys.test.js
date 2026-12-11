import { test } from "node:test";
import assert from "node:assert/strict";
import { remapByEkey, renameRows, shiftedEkeys } from "../mods/agent-chat/frozen-keys.js";

test("prepended rows push the frozen rows' ordinals by their own type", () => {
  const frozen = [
    { type: "user", ekey: "user#1", key: "user#1:abc" },
    { type: "assistant", ekey: "assistant#1", key: "assistant#1:def" },
    { type: "user", ekey: "user#2", key: "user#2:ghi" },
  ];
  const added = [{ type: "user" }, { type: "assistant" }, { type: "assistant" }, { type: "tool" }];
  const rename = shiftedEkeys(frozen, added);
  assert.deepEqual([...rename], [
    ["user#1", "user#2"],
    ["assistant#1", "assistant#3"],
    ["user#2", "user#3"],
  ]);
  renameRows(frozen, rename);
  assert.deepEqual(
    frozen.map((b) => [b.ekey, b.key]),
    [
      ["user#2", "user#2:abc"],
      ["assistant#3", "assistant#3:def"],
      ["user#3", "user#3:ghi"],
    ]
  );
});

test("state follows the renamed rows; other row keys are dropped", () => {
  const frozenKeys = new Set(["user#1", "user#2"]);
  const rename = new Map([
    ["user#1", "user#2"],
    ["user#2", "user#3"],
  ]);
  const heights = new Map([
    ["user#1", 40],
    ["user#2", 60],
    ["assistant#9", 300],
    ["chat-load-earlier-row", 36],
  ]);
  // user#1's height moves to user#2 and user#2's to user#3, without one
  // overwriting the other; assistant#9 now names another row and goes.
  assert.deepEqual([...remapByEkey(heights, rename, frozenKeys)], [
    ["user#2", 40],
    ["user#3", 60],
    ["chat-load-earlier-row", 36],
  ]);
});

test("nothing is renamed when no row of a frozen type was added", () => {
  assert.equal(shiftedEkeys([{ type: "user", ekey: "user#4" }], [{ type: "tool" }]).size, 0);
});
