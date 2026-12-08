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
const ROW_BOUNDS = [
  { top: 0, bottom: 80 },
  { top: 80, bottom: 880 },
  { top: 880, bottom: 960 },
  { top: 960, bottom: 1760 },
  { top: 1760, bottom: 1840 },
  { top: 1840, bottom: 2640 },
];

function stickyAt(scrollY, viewportHeight = 400) {
  return stickyUserForViewport(TURNS, { rowBounds: ROW_BOUNDS, scrollY, viewportHeight });
}

test("the pill shows the latest prompt above a viewport containing only replies", () => {
  const sticky = stickyAt(1000);
  assert.equal(sticky.block.text, "second prompt");
  assert.equal(sticky.index, 2);
  assert.equal(sticky.offset, 880);
});

test("even one pixel of a user row at either edge hides the pill", () => {
  assert.equal(stickyAt(959), null);
  assert.equal(stickyAt(960).block.text, "second prompt");
  assert.equal(stickyAt(1360).block.text, "second prompt");
  assert.equal(stickyAt(1361), null);
  assert.equal(stickyAt(1840).block.text, "third prompt");
});

test("a user row covering the entire viewport hides the pill", () => {
  assert.equal(stickyAt(890, 40), null);
});

test("there is no pill before the first prompt or while bounds are unmeasured", () => {
  const blocks = [{ type: "user", text: "first prompt" }];
  const viewport = { rowBounds: [{ top: 700, bottom: 780 }], scrollY: 0, viewportHeight: 400 };
  assert.equal(stickyUserForViewport(blocks, viewport), null);
  assert.equal(stickyUserForViewport([], viewport), null);
  assert.equal(stickyAt(1000, 0), null);
  assert.equal(stickyUserForViewport(blocks, {
    ...viewport, rowBounds: [{ top: 12, bottom: NaN }], scrollY: 100,
  }), null);
});

test("a prompt before the rendered window only shows when its viewport has no user row", () => {
  const blocks = [
    { type: "assistant", text: "reply to an earlier prompt" },
    { type: "user", text: "later prompt" },
    { type: "assistant", text: "later reply" },
  ];
  const viewport = {
    rowBounds: [{ top: 12, bottom: 1000 }, { top: 1000, bottom: 1080 }, { top: 1080, bottom: 1800 }],
    scrollY: 0,
    viewportHeight: 400,
    history: [{ type: "user", text: "earlier prompt" }, { type: "tool_group", tools: [] }, ...blocks],
    windowStart: 2,
  };
  const sticky = stickyUserForViewport(blocks, viewport);
  assert.equal(sticky.block.text, "earlier prompt");
  assert.equal(sticky.beforeWindow, true);
  assert.equal(sticky.offset, null);
  assert.equal(stickyUserForViewport(blocks, { ...viewport, scrollY: 601 }), null);
  assert.equal(stickyUserForViewport(blocks, { ...viewport, scrollY: 1080 }).block.text, "later prompt");
});

test("blank rows hide the pill while visible but supply no prompt text", () => {
  const blocks = [{ type: "user", text: "real prompt" }, { type: "user", text: " " }];
  const viewport = {
    rowBounds: [{ top: 0, bottom: 80 }, { top: 800, bottom: 880 }],
    viewportHeight: 400,
    scrollY: 500,
  };
  assert.equal(stickyUserForViewport(blocks, viewport), null);
  assert.equal(stickyUserForViewport(blocks, { ...viewport, scrollY: 880 }).block.text, "real prompt");
});

test("estimated jump offsets scale to the measured content height", () => {
  const estimated = [0, 1000];
  assert.deepEqual(rescaleRowOffsets(estimated, 2000, 1000), [0, 500]);
  assert.equal(rescaleRowOffsets(estimated, 2000, 0), estimated);
  assert.equal(rescaleRowOffsets(estimated, 0, 1000), estimated);
  assert.equal(rescaleRowOffsets(estimated, 1000, 1000), estimated);
  const layout = computeFeedLayout(TURNS, null, 600, false, 760);
  assert.ok(layout.contentHeight >= layout.rowOffsets.at(-1));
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
