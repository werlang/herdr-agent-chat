import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeFeedLayout,
  stickyUserForViewport,
  stickyUserLabel,
} from "../mods/agent-chat/transcript-blocks.js";

const TURNS = [
  { type: "user", text: "first prompt" },
  { type: "assistant", text: "first reply" },
  { type: "user", text: "second prompt" },
  { type: "assistant", text: "second reply" },
  { type: "user", text: "third prompt" },
  { type: "assistant", text: "third reply" },
];
// Hand-laid offsets: each reply is tall enough that its prompt scrolls off.
const OFFSETS = [0, 80, 880, 960, 1760, 1840];

test("sticky prompt at the live tail is the last user message", () => {
  // Bottom of a 600px viewport scrolled to the end covers every prompt.
  const sticky = stickyUserForViewport(TURNS, OFFSETS, 1400, 600);
  assert.equal(sticky.block.text, "third prompt");
  assert.equal(sticky.index, 4);
  assert.equal(sticky.offset, 1760);
});

test("scrolling up past a prompt switches the sticky header to the previous one", () => {
  // Second prompt (880) still above the bottom edge (400 + 600): it governs.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 400, 600).block.text, "second prompt");
  // Scrolled beyond it: bottom edge (200 + 600) no longer reaches it.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 200, 600).block.text, "first prompt");
  // And back down again.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 400, 600).block.text, "second prompt");
});

test("no sticky prompt before the first user message is reached", () => {
  const blocks = [
    { type: "notice", tone: "info", text: "Model set to X" },
    { type: "user", text: "hello" },
  ];
  assert.equal(stickyUserForViewport(blocks, [0, 700], 0, 600), null);
  assert.equal(stickyUserForViewport([], [], 0, 600), null);
  assert.equal(stickyUserForViewport([{ type: "assistant", text: "hi" }], [0], 0, 600), null);
});

test("sticky prompt follows computeFeedLayout offsets over a long session", () => {
  const reply = (n) => Array.from({ length: 30 }, (_, i) => `Line ${i} of reply ${n}`).join("\n\n");
  const blocks = [
    { type: "user", text: "prompt one" },
    { type: "assistant", text: reply(1) },
    { type: "user", text: "prompt two" },
    { type: "assistant", text: reply(2) },
  ];
  const { rowOffsets, maxScroll } = computeFeedLayout(blocks, null, 400, false, 760);
  assert.ok(maxScroll > 0);
  // Pinned at the tail, the agent is answering prompt two.
  assert.equal(stickyUserForViewport(blocks, rowOffsets, maxScroll, 400).block.text, "prompt two");
  // Scrolled to the very top (with the load-earlier row taking 44px), prompt one governs.
  assert.equal(stickyUserForViewport(blocks, rowOffsets, 0, 400).block.text, "prompt one");
});

test("sticky label collapses whitespace, prefixes the sender, and uses the long preview", () => {
  assert.equal(stickyUserLabel({ type: "user", text: "hello\n\n  wide   world " }), "hello wide world");
  assert.equal(stickyUserLabel({ type: "user", text: "do it", from: "t5" }), "from t5: do it");
  assert.equal(
    stickyUserLabel({ type: "user", text: "x".repeat(900), isLong: true, preview: "first lines\n…" }),
    "first lines …"
  );
  assert.equal(stickyUserLabel({ type: "user", text: "  " }), "");
  assert.equal(stickyUserLabel(null), "");
});
