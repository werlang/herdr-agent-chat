import assert from "node:assert/strict";
import test from "node:test";
import { deliverMessage, attachmentsIn, nextAttachmentNumber, removeAttachmentMarker, screenImageCount, splitMessage } from "../mods/agent-chat/composer-attachments.js";

const attachments = new Map([[1, { kind: "Image" }], [2, { kind: "Image" }]]);

/** A prompt that attaches pasted image paths, unless told not to. */
function agent(text, attaches = true) {
  const log = [];
  let screen = "";
  return {
    log,
    run: () => deliverMessage({
      text, attachments,
      put: async (n) => `/tmp/${n}.png`,
      paste: async (s) => { log.push(s); if (attaches && s.startsWith("/tmp/")) screen += "[Image #1]"; },
      read: async () => screen,
      keys: async (k) => { log.push(k); },
      wait: async () => {},
    }),
  };
}

test("only markers still in the text are attached, once, in place", async () => {
  assert.deepEqual(attachmentsIn("a [Image #2] [Image #2] [Image #9]", attachments), [2]);
  assert.deepEqual(splitMessage("a [Image #2] b [Image #2]", attachments), [{ text: "a " }, { attachment: 2 }, { text: " b " }]);
  const a = agent("see [Image #2] ok");
  await a.run();
  assert.deepEqual(a.log, ["see ", "/tmp/2.png", " ok", ["enter"]]);
});

test("removing an image removes its marker and frees its number", () => {
  assert.equal(removeAttachmentMarker("a [Image #1] b [Image #11]", 1, "Image"), "a b [Image #11]");
  assert.equal(nextAttachmentNumber(new Map([[1, {}], [3, {}]])), 2);
});

test("an image that does not attach is never submitted and is taken back", async () => {
  const a = agent("x [Image #1]", false);
  await assert.rejects(a.run(), /did not attach/);
  assert.deepEqual(a.log.at(-1), Array("x /tmp/1.png".length).fill("backspace"));
});

test("Antigravity's leftover media is dropped with Esc only when idle", async () => {
  for (const idle of [true, false]) {
    const log = [];
    const run = deliverMessage({
      text: "[Image #1]", attachments, put: async () => "/tmp/1.png", paste: async () => {},
      read: async () => "▸ 📎 1 media attached", keys: async (k) => { log.push(k[0]); }, wait: async () => {}, idle: () => idle,
    });
    await assert.rejects(run, idle ? /nothing was sent$/ : /Remove the attached media/);
    assert.equal(log.includes("esc"), idle);
  }
});

test("text cannot end the paste early", async () => {
  const a = agent("a\x1b[201~\r\nb [Image #1]");
  await a.run();
  assert.equal(a.log[0], "a[201~\nb ");
});

test("every harness's attachment mark is recognised", () => {
  assert.equal(screenImageCount("[Image #1] [Image 2]\n▸ 📎 2 media attached"), 4);
});

test("selected files become readable paths in the prompt, interleaved with native images", async () => {
  const selected = new Map([...attachments, [3, { kind: "File" }], [4, { kind: "File" }]]);
  const paths = { 2: "/tmp/preview.png", 3: "/tmp/Project Notes.pdf", 4: "/tmp/source.js" };
  const events = [];
  let screen = "";
  await deliverMessage({
    text: "Read[File #3][File #4]and compare [Image #2]",
    attachments: selected,
    put: async (n) => { events.push(["transfer", n]); return paths[n]; },
    paste: async (text) => {
      events.push(["paste", text]);
      if (text === "/tmp/preview.png") screen = "[Image #1]";
    },
    read: async () => screen,
    keys: async (keys) => { events.push(keys); },
    wait: async () => {},
    onSubmit: (prompt) => { events.push(["submit", prompt]); },
  });
  assert.deepEqual(events, [
    ["transfer", 3], ["transfer", 4], ["transfer", 2],
    ["paste", 'Read "/tmp/Project Notes.pdf" "/tmp/source.js" and compare '],
    ["paste", "/tmp/preview.png"],
    ["submit", 'Read "/tmp/Project Notes.pdf" "/tmp/source.js" and compare  [Image #1] '],
    ["enter"],
  ]);
});

test("removing a selected file skips its transfer and a failed transfer leaves the prompt untouched", async () => {
  const selected = new Map([[1, { kind: "File" }], [2, { kind: "File" }]]);
  const text = removeAttachmentMarker("Read [File #1] [File #2]", 1, "File");
  const actions = [];
  await assert.rejects(deliverMessage({
    text,
    attachments: selected,
    put: async (n) => { actions.push(["transfer", n]); throw new Error("File was moved"); },
    paste: async (text) => { actions.push(["paste", text]); },
    keys: async (keys) => { actions.push(keys); },
  }), /File was moved/);
  assert.deepEqual(actions, [["transfer", 2]]);
});
