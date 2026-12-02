import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgePendingMessages, newUserTurns, submittedPrompt } from "../mods/agent-chat/pending-message.js";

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
