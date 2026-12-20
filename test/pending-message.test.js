import assert from "node:assert/strict";
import test from "node:test";
import {
  acknowledgePendingMessages,
  draftStillInComposer,
  ensureSubmitted,
  markPendingDelivered,
  newUserTurns,
  PENDING_IDLE_LIMIT_MS,
  PENDING_SETTLE_MS,
  settlePendingMessages,
  submittedPrompt,
} from "../mods/agent-chat/pending-message.js";

const user = (text) => ({ type: "user", text });
const sending = (text) => ({ expected: submittedPrompt(text) });

test("one new terminal turn confirms exactly one identical pending message", () => {
  const first = sending("Run the checks");
  const second = sending("Run the checks");
  const old = [user("Run the checks")];
  const updated = [...old, user("Run the checks")];
  assert.deepEqual(acknowledgePendingMessages([first, second], newUserTurns(old, updated)), [second]);
  assert.deepEqual(acknowledgePendingMessages([second], newUserTurns(updated, updated)), [second]);
  assert.deepEqual(acknowledgePendingMessages([second], newUserTurns(updated, [...updated, user("Run the checks")])), []);
});

test("loading older history does not confirm a pending send", () => {
  const pending = sending("Run the checks");
  const old = [user("Context"), user("One other question")];
  const updated = [user("Run the checks"), ...old];
  assert.deepEqual(acknowledgePendingMessages([pending], newUserTurns(old, updated)), [pending]);
  assert.deepEqual(newUserTurns(old, [old[1], user("A newer turn")]), [user("A newer turn")]);
});

test("a turn wrapped with this panel's own terminal identity confirms the pending send", () => {
  const pending = sending("mas nao foi implementado o split?");
  const wrapped = user('<hc from="t1ckr">mas nao foi implementado o split?</hc>');
  assert.deepEqual(acknowledgePendingMessages([pending], [wrapped], ["t1ckr"]), []);
  assert.deepEqual(acknowledgePendingMessages([pending], [wrapped], ["t-other"]), [pending]);
  assert.deepEqual(acknowledgePendingMessages([pending], [
    user('<hc from="rpi5/t1ckr">mas nao foi implementado o split?</hc>'),
  ], ["t1ckr"]), []);
  assert.deepEqual(acknowledgePendingMessages([pending], [
    user('<hc from="t1ckr worker">mas nao foi implementado o split?</hc>'),
  ], ["rpi5/t1ckr"]), []);
  assert.deepEqual(acknowledgePendingMessages([pending], [
    { type: "user", from: "t1ckr", text: "mas nao foi implementado o split?" },
  ], ["t1ckr"]), []);
});

test("local wrappers and attachment summaries confirm the actual prompt, while foreign messages do not", () => {
  const fileAndImage = sending('Read "/tmp/Project Notes.pdf" and compare [Image #1]');
  const imageOnly = sending("[Image #1]");
  const turns = [
    user('<hc from="t9">Read "/tmp/Project Notes.pdf" and compare [Image #1]</hc>'),
    user('Read "/tmp/Project Notes.pdf" and compare'),
    user("<hc from=\"ppid:42\">[Image #5]</hc>"),
  ];
  assert.deepEqual(acknowledgePendingMessages([fileAndImage, imageOnly], turns), [fileAndImage]);
  assert.deepEqual(acknowledgePendingMessages([fileAndImage], [
    user('Read "/tmp/Project Notes.pdf" and compare\n\n🖼 1 image'),
  ]), []);
});

test("draftStillInComposer detects unsubmitted long text or paste markers but ignores history", () => {
  const longText = "Please inspect the whole payment pipeline and explain why retries stall after timeout.";
  const rule = "─".repeat(40);
  const stuckLiteral = [
    "Previous assistant reply",
    rule,
    `> ${longText}`,
    rule,
  ].join("\n");
  const stuckMarker = [
    "Previous assistant reply",
    rule,
    "❯ [Pasted text #1 +12 lines]",
    rule,
  ].join("\n");
  const submitted = [
    `> ${longText}`,
    "Working on it...",
    rule,
    "> ",
    rule,
  ].join("\n");

  assert.equal(draftStillInComposer(stuckLiteral, longText), true);
  assert.equal(draftStillInComposer(stuckMarker, longText), true);
  assert.equal(draftStillInComposer(submitted, longText), false);
});

test("ensureSubmitted presses enter once when a long paste stays in the composer", async () => {
  const rule = "─".repeat(40);
  const longText = "Long message that needs a follow-up enter after bracketed paste finishes.";
  const screens = [
    [rule, `> ${longText}`, rule].join("\n"),
    [longText, rule, "> ", rule].join("\n"),
  ];
  const pressed = [];
  const retries = await ensureSubmitted({
    text: longText,
    read: async () => screens.shift() || "",
    press: async (key) => pressed.push(key),
    wait: async () => {},
  });
  assert.equal(retries, 1);
  assert.deepEqual(pressed, ["enter"]);
});

test("ensureSubmitted does not press enter when a choice menu is open or turn is confirmed", async () => {
  const rule = "─".repeat(40);
  const stuck = [rule, "> [Pasted text #1 +10 lines]", rule].join("\n");
  const pressed = [];
  await ensureSubmitted({
    text: "Long message",
    read: async () => stuck,
    press: async (key) => pressed.push(key),
    wait: async () => {},
    isChoice: () => true,
  });
  await ensureSubmitted({
    text: "Long message",
    read: async () => stuck,
    press: async (key) => pressed.push(key),
    wait: async () => {},
    isPending: () => false,
  });
  assert.deepEqual(pressed, []);
});

test("a delivered send is settled by the feed's newest prompt even when the diff missed it", () => {
  const pending = sending("salas aparecem como [object]");
  markPendingDelivered(pending, [user("Earlier")], 0);
  const feed = [user("Earlier"), user("salas aparecem\ncomo [object]")];
  assert.deepEqual(settlePendingMessages([pending], { blocks: feed, status: "working", now: 1 }), []);
});

test("a repeated prompt is not settled by the copy already on screen", () => {
  const pending = sending("continue");
  const feed = [user("continue")];
  markPendingDelivered(pending, feed, 0);
  assert.deepEqual(settlePendingMessages([pending], { blocks: feed, status: "done", now: 1 }), [pending]);
});

test("an undelivered send never settles", () => {
  const pending = sending("hello");
  assert.deepEqual(settlePendingMessages([pending], { blocks: [], status: "idle", now: 10 ** 9 }), [pending]);
});

test("a delivered send settles once the agent worked and is idle again", () => {
  const pending = sending("hello");
  markPendingDelivered(pending, [], 0);
  const settle = (status, now) => settlePendingMessages([pending], { blocks: [], status, now });
  assert.deepEqual(settle("working", 100), [pending]);
  assert.deepEqual(settle("done", 200), [pending]);
  assert.deepEqual(settle("done", 200 + PENDING_SETTLE_MS - 1), [pending]);
  assert.deepEqual(settle("done", 200 + PENDING_SETTLE_MS), []);
});

test("a blocked agent keeps the send; one that never starts lets it go after the limit", () => {
  const pending = sending("hello");
  markPendingDelivered(pending, [], 0);
  const settle = (status, now) => settlePendingMessages([pending], { blocks: [], status, now });
  assert.deepEqual(settle("blocked", PENDING_IDLE_LIMIT_MS * 2), [pending]);
  assert.deepEqual(settle("idle", PENDING_IDLE_LIMIT_MS), [pending]);
  assert.deepEqual(settle("idle", PENDING_IDLE_LIMIT_MS + PENDING_SETTLE_MS - 1), [pending]);
  assert.deepEqual(settle("idle", PENDING_IDLE_LIMIT_MS + PENDING_SETTLE_MS), []);
});
