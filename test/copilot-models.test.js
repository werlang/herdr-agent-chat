import test from "node:test";
import assert from "node:assert/strict";
import { copilotModelId, parseCopilotPicker } from "../mods/agent-chat/copilot-models.js";

const SCREEN = `
                           Tier                            ┃
 ❯ Copilot Fusion          ← Standard →                    ┃
                                                           ┃
                           Context    Reasoning            ┃
   Recent models                                           ┃
   MAI Code 2 Flash *      922K       Medium               ┃
   GPT-6 Luna ✓            272K       Extra High           ┃
                                                           ┃
   Recommended models                                      ┃
   GPT-5.6 Luna (default)  200K       Medium               ┃
   MAI Code 2 *            922K       Medium               ┃
   GPT-6 Luna              272K       Extra High           ┃
   Unavailable models                                      ┃
   gpt-6.2-sol             —          —                    ┃
`;

test("reads usable models once, without marks", () => {
  assert.deepEqual(parseCopilotPicker(SCREEN), [
    { id: "mai-code-2-flash", label: "MAI Code 2 Flash" },
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { id: "mai-code-2", label: "MAI Code 2" },
  ]);
});

test("builds the id /model takes", () => {
  assert.equal(copilotModelId("Claude Sonnet 5.5"), "claude-sonnet-5.5");
});
