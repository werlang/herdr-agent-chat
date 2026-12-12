import { test } from "node:test";
import assert from "node:assert/strict";

import { agentReference } from "../mods/agent-chat/agent-reference.js";

const TAB = { id: "tb1", name: "Chat" };
const SPACE = { id: "sp1", name: "herdr-agent-chat" };

test("a local agent carries app, state, title, tab, space, folder and the hc address", () => {
  assert.equal(
    agentReference({
      address: "t9",
      machine: null,
      app: "opencode",
      state: "working",
      title: "Fix the parser",
      tab: TAB,
      space: SPACE,
      cwd: "/src/agent-chat",
    }),
    't9 — herdr · opencode working · "Fix the parser" · tab "Chat" (tb1) · space "herdr-agent-chat" (sp1) · /src/agent-chat · hc: get/read/send/wait t9'
  );
});

test("a remote space qualifies a bare address with its machine", () => {
  assert.equal(
    agentReference({ address: "t9", machine: "rpi5", app: "claude-code", state: "idle" }),
    "rpi5/t9 — herdr · claude-code idle · hc: get/read/send/wait rpi5/t9"
  );
});

test("an address that already names its machine is not qualified twice", () => {
  assert.equal(
    agentReference({ address: "rpi5/t9", machine: "rpi5", app: "opencode", state: "done" }),
    "rpi5/t9 — herdr · opencode done · hc: get/read/send/wait rpi5/t9"
  );
});

test("a title equal to the app is dropped, and missing context is skipped cleanly", () => {
  assert.equal(
    agentReference({ address: "t3", app: "codex", title: "codex", state: "" }),
    "t3 — herdr · codex · hc: get/read/send/wait t3"
  );
});

test("no address means nothing to copy", () => {
  assert.equal(agentReference({ address: "", app: "opencode" }), "");
  assert.equal(agentReference(null), "");
});
