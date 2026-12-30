import assert from "node:assert/strict";
import test from "node:test";
import { isAutoTabName, promptTitle, rememberTabName } from "../mods/agent-chat/tab-title.js";

test("a prompt's first worded line becomes a short title", () => {
  assert.equal(promptTitle("\n  fix   the bug \nmore"), "fix the bug");
  assert.equal(promptTitle("[Image #1]\nlook at this"), "look at this");
  const long = promptTitle("x".repeat(80));
  assert.equal(long.length, 42);
  assert.ok(long.endsWith("…"));
});

test("bare commands and attachment-only messages give no title", () => {
  for (const text of ["", "/compact", "[File #2]", "[Image #1]\n\n<context>\nfoo\n</context>"]) {
    assert.equal(promptTitle(text), "");
  }
  assert.equal(promptTitle("/review the parser"), "/review the parser");
});

test("only default names and names the chat gave are replaced", () => {
  for (const name of ["", null, "Agent Chat", "New tab", "tb12", "4"]) assert.ok(isAutoTabName(name, { remembered: "old" }));
  assert.ok(isAutoTabName("first", { remembered: "first" }));
  assert.equal(isAutoTabName("My tab", { remembered: "first", prompts: ["My tab"] }), false);
  assert.equal(isAutoTabName("My tab"), false);
});

test("names given before they were remembered are recognized", () => {
  assert.ok(isAutoTabName("fix the bug", { prompts: ["fix the bug\nmore"] }));
  assert.ok(isAutoTabName(promptTitle("word ".repeat(30))));
  assert.equal(isAutoTabName("Short…"), false);
});

test("remembered names are bounded and keep the newest", () => {
  let names = null;
  for (let i = 0; i < 205; i++) names = rememberTabName(names, `tb-${i}`, `n${i}`);
  names = rememberTabName(names, "tb-5", "again");
  assert.equal(Object.keys(names).length, 200);
  assert.equal(names["tb-5"], "again");
});
