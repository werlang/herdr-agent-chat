import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextRevealLength,
  revealStart,
  REVEAL_MAX_CHARS,
  REVEAL_STEPS,
  REVEAL_BACKLOG_CHARS,
  REVEAL_MAX_STEP_CHARS,
} from "../mods/agent-chat/paced-reveal.js";
import { currentPromptKey, promptOutline } from "../mods/agent-chat/prompt-outline.js";

const reply = "The quick brown fox jumps over the lazy dog. ".repeat(20).trim();

test("nextRevealLength always progresses and finishes", () => {
  let shown = 0;
  let steps = 0;
  while (shown < reply.length) {
    const next = nextRevealLength(reply, shown);
    assert.ok(next > shown, `stuck at ${shown}`);
    shown = next;
    steps++;
  }
  assert.equal(shown, reply.length);
  assert.ok(steps < 80, `${steps} steps`);
});

test("nextRevealLength ends each step at a word boundary", () => {
  let shown = 0;
  while (shown < reply.length) {
    shown = nextRevealLength(reply, shown);
    if (shown < reply.length) assert.match(reply[shown], /\s/, `cut inside a word at ${shown}`);
  }
});

test("nextRevealLength eases out: the first step of a long backlog is the biggest", () => {
  const first = nextRevealLength(reply, 0);
  assert.ok(first >= Math.floor(reply.length / REVEAL_STEPS));
  const late = nextRevealLength(reply, reply.length - 40) - (reply.length - 40);
  assert.ok(late < first);
});

test("nextRevealLength does not split an emoji", () => {
  // A run with no spaces to snap to: the cut lands inside the run.
  const text = "😀".repeat(200);
  let shown = 0;
  while (shown < text.length) {
    shown = nextRevealLength(text, shown);
    const code = text.charCodeAt(shown - 1);
    assert.ok(!(code >= 0xd800 && code <= 0xdbff), `split a surrogate pair at ${shown}`);
  }
});

test("nextRevealLength shows a few words per step and jumps a long backlog", () => {
  const long = "word ".repeat(2000);
  const first = nextRevealLength(long, 0);
  assert.ok(first >= long.length - REVEAL_BACKLOG_CHARS, "the backlog beyond the last stretch is shown at once");
  const step = nextRevealLength(long, first) - first;
  assert.ok(step <= REVEAL_MAX_STEP_CHARS + 24, `${step} chars in one step`);
});

test("revealStart: a rewritten reply continues from what was visible", () => {
  const onScreen = [{ type: "assistant", ekey: "assistant#3", text: "wrapped lines\nare joined." }];
  const next = { ekey: "assistant#3", text: "wrapped lines are\njoined. Next part." };
  assert.equal(revealStart(next, null, onScreen), onScreen[0].text.length);
  // Trimmed whitespace only: nothing new to type.
  assert.equal(revealStart({ ekey: "assistant#1", text: "Done." }, null, [{ type: "assistant", ekey: "assistant#1", text: "Done. " }]), null);
});

test("revealStart: a new reply starts from nothing", () => {
  const onScreen = [{ type: "user", ekey: "user#1", text: "hi" }];
  assert.equal(revealStart({ ekey: "assistant#1", text: "Hello there." }, null, onScreen), 0);
});

test("revealStart: a reply that grew continues from what was drawn", () => {
  const onScreen = [{ type: "assistant", ekey: "assistant#1", text: "Hello" }];
  assert.equal(revealStart({ ekey: "assistant#1", text: "Hello there." }, null, onScreen), 5);
});

test("revealStart: a reveal in progress keeps its position as the text grows", () => {
  const reveal = { ekey: "assistant#1", full: "Hello there.", shown: 6 };
  const onScreen = [{ type: "assistant", ekey: "assistant#1", text: "Hello ", revealFull: "Hello there." }];
  assert.equal(revealStart({ ekey: "assistant#1", text: "Hello there. More." }, reveal, onScreen), 6);
});

test("revealStart: unchanged, already drawn elsewhere, or too long text is drawn directly", () => {
  const onScreen = [{ type: "assistant", ekey: "assistant#1", text: "Done." }];
  assert.equal(revealStart({ ekey: "assistant#1", text: "Done." }, null, onScreen), null);
  // Older turns loaded above shift ordinals: the same reply is now assistant#3.
  assert.equal(revealStart({ ekey: "assistant#3", text: "Done." }, null, onScreen), null);
  assert.equal(revealStart({ ekey: "assistant#2", text: "x".repeat(REVEAL_MAX_CHARS + 1) }, null, onScreen), null);
});

test("promptOutline lists prompts oldest first, numbered from the first", () => {
  const outline = promptOutline([
    { type: "user", text: "first  question" },
    { type: "assistant", text: "a" },
    { type: "user", text: "second", from: "t3" },
    { type: "user", text: "sending", provisional: "Sending…" },
    { type: "user", text: "   " },
  ]);
  assert.deepEqual(
    outline.map(({ label, number }) => [number, label]),
    [
      [1, "first question"],
      [2, "from t3: second"],
    ]
  );
});

test("promptOutline shortens very long prompts", () => {
  const [entry] = promptOutline([{ type: "user", text: "word ".repeat(100) }]);
  assert.ok(entry.label.length <= 160);
  assert.ok(entry.label.endsWith("…"));
});

test("currentPromptKey: the last prompt starting above the reading line", () => {
  const rows = [
    { type: "user", ekey: "u1", text: "one" },
    { type: "assistant", ekey: "a1", text: "x" },
    { type: "user", ekey: "u2", text: "two" },
    { type: "assistant", ekey: "a2", text: "y" },
  ];
  const bounds = [
    { top: 0, bottom: 40 },
    { top: 40, bottom: 1000 },
    { top: 1000, bottom: 1040 },
    { top: 1040, bottom: 2000 },
  ];
  const at = (scrollY, extra = {}) =>
    currentPromptKey(rows, bounds, { scrollY, viewportHeight: 600, pinned: false, history: rows, ...extra });
  assert.equal(at(0), "u1");
  // u2 starts at 1000: below the line (800 + 180 = 980) it is not read yet...
  assert.equal(at(800), "u1");
  // ...and above it, it is.
  assert.equal(at(850), "u2");
  // At the live tail the newest prompt is current, wherever it sits.
  assert.equal(at(0, { pinned: true }), "u2");
});

test("currentPromptKey: a prompt before the built rows counts as above them", () => {
  const history = [
    { type: "user", ekey: "u1", text: "one" },
    { type: "assistant", ekey: "a1", text: "x" },
    { type: "assistant", ekey: "a2", text: "y" },
    { type: "user", ekey: "u2", text: "two" },
  ];
  const visible = history.slice(2);
  const bounds = [
    { top: 0, bottom: 500 },
    { top: 500, bottom: 540 },
  ];
  const view = { scrollY: 0, viewportHeight: 400, pinned: false, history, windowStart: 2 };
  assert.equal(currentPromptKey(visible, bounds, view), "u1");
  // Above every loaded prompt, the turn's prompt is not loaded: none is current.
  assert.equal(currentPromptKey(visible, bounds, { ...view, windowStart: 0 }), null);
});
