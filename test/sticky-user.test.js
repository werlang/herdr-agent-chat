import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeFeedLayout,
  rescaleRowOffsets,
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

// Px from the viewport top to the pill's bottom edge (top offset + height).
const INSET = 40;

test("pill switches to a prompt only once its balloon passes under the pill", () => {
  // Scrolled to 1400: the third prompt (1760) is in the viewport below the
  // pill edge (1400 + 40) but has not passed it, so the second governs.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 1400, INSET).block.text, "second prompt");
  // Scrolled until the third prompt's top reaches the pill edge (1720 + 40): it governs.
  const sticky = stickyUserForViewport(TURNS, OFFSETS, 1720, INSET);
  assert.equal(sticky.block.text, "third prompt");
  assert.equal(sticky.index, 4);
  assert.equal(sticky.offset, 1760);
});

test("scrolling a prompt back above the pill switches the pill to the previous one", () => {
  // Second prompt (880) has passed the pill edge (840 + 40): it governs.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 840, INSET).block.text, "second prompt");
  // Scrolled back above it (830 + 40 < 880): the first governs again.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 830, INSET).block.text, "first prompt");
  // And back down again.
  assert.equal(stickyUserForViewport(TURNS, OFFSETS, 840, INSET).block.text, "second prompt");
});

test("no sticky prompt before the first user message passes the pill", () => {
  const blocks = [
    { type: "notice", tone: "info", text: "Model set to X" },
    { type: "user", text: "hello" },
  ];
  assert.equal(stickyUserForViewport(blocks, [0, 700], 0, INSET), null);
  assert.equal(stickyUserForViewport([], [], 0, INSET), null);
  assert.equal(stickyUserForViewport([{ type: "assistant", text: "hi" }], [0], 0, INSET), null);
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
  // Pinned at the tail, prompt two's balloon has passed the pill: it governs.
  assert.equal(stickyUserForViewport(blocks, rowOffsets, maxScroll, INSET).block.text, "prompt two");
  // Scrolled to the very top (with the load-earlier row taking 44px), prompt one governs.
  assert.equal(stickyUserForViewport(blocks, rowOffsets, 0, INSET).block.text, "prompt one");
});

test("prompt before the rendered window governs when the window holds no user block", () => {
  // A long turn fills the bounded window with assistant texts, so the prompt
  // that started it sits before `windowStart`, outside the visible blocks.
  const visible = Array.from({ length: 8 }, (_, i) => ({ type: "assistant", text: `reply part ${i}` }));
  const offsets = visible.map((_b, i) => 12 + i * 300);
  const earlier = [
    { type: "user", text: "previous prompt" },
    { type: "assistant", text: "previous reply" },
    { type: "user", text: "the prompt being answered" },
    { type: "tool_group", tools: [] },
  ];
  const sticky = stickyUserForViewport(visible, offsets, 0, INSET, earlier);
  assert.equal(sticky.block.text, "the prompt being answered");
  assert.equal(sticky.beforeWindow, true);
  assert.equal(sticky.offset, null);
});

test("a reached in-window prompt still wins over the pre-window fallback", () => {
  const visible = [
    { type: "assistant", text: "tail of previous reply" },
    { type: "user", text: "in-window prompt" },
    { type: "assistant", text: "its reply" },
  ];
  const sticky = stickyUserForViewport(visible, [0, 30, 300], 0, INSET, [{ type: "user", text: "older prompt" }]);
  assert.equal(sticky.block.text, "in-window prompt");
  assert.equal(sticky.beforeWindow, undefined);
});

test("above the first in-window prompt, the pre-window prompt governs", () => {
  const visible = [
    { type: "assistant", text: "tail of previous reply" },
    { type: "user", text: "later prompt" },
  ];
  // The later prompt (1000) has not passed the pill edge (40) yet.
  const sticky = stickyUserForViewport(visible, [0, 1000], 0, INSET, [{ type: "user", text: "earlier prompt" }]);
  assert.equal(sticky.block.text, "earlier prompt");
  assert.equal(sticky.beforeWindow, true);
});

test("blank user blocks never govern the sticky header", () => {
  const visible = [
    { type: "user", text: "real prompt" },
    { type: "user", text: "   " },
    { type: "assistant", text: "reply" },
  ];
  assert.equal(stickyUserForViewport(visible, [0, 20, 200], 0, INSET).block.text, "real prompt");
  const earlier = [
    { type: "user", text: "earlier real prompt" },
    { type: "user", text: "  " },
  ];
  assert.equal(
    stickyUserForViewport([{ type: "assistant", text: "reply" }], [0], 0, INSET, earlier).block.text,
    "earlier real prompt"
  );
  assert.equal(stickyUserForViewport([{ type: "assistant", text: "reply" }], [0], 0, INSET, []), null);
});

test("rescaling estimated offsets to the measured height removes the switch lag", () => {
  // Estimates run 2x long: at scrollY 470 the real second prompt (500) has
  // just passed the pill edge (470 + 40), but its estimate (1000) has not.
  const estimated = [0, 1000];
  assert.deepEqual(rescaleRowOffsets(estimated, 2000, 1000), [0, 500]);
  // Nothing measured yet (or nothing to rescale against): offsets unchanged.
  assert.equal(rescaleRowOffsets(estimated, 2000, 0), estimated);
  assert.equal(rescaleRowOffsets(estimated, 0, 1000), estimated);
  assert.equal(rescaleRowOffsets(estimated, 1000, 1000), estimated);
  const blocks = [
    { type: "user", text: "first prompt" },
    { type: "user", text: "second prompt" },
  ];
  // Unrescaled, the second prompt governs only after its estimate drifts
  // past the pill; rescaled, it governs as soon as it actually passes it.
  assert.equal(stickyUserForViewport(blocks, estimated, 470, INSET).block.text, "first prompt");
  assert.equal(stickyUserForViewport(blocks, rescaleRowOffsets(estimated, 2000, 1000), 470, INSET).block.text, "second prompt");
  // computeFeedLayout exposes the unclamped estimated height to rescale against.
  const layout = computeFeedLayout(blocks, null, 600, false, 760);
  assert.ok(layout.contentHeight >= layout.rowOffsets[1]);
  assert.equal(layout.totalHeight, Math.max(600, layout.contentHeight));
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
