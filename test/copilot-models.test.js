import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCopilotModel,
  copilotModelId,
  isCopilotPickerOpen,
  normalizeCopilotEffort,
  parseCopilotHighlightedRow,
  parseCopilotModelsResponse,
} from "../mods/agent-chat/copilot-models.js";
import { parseScreenModel } from "../mods/agent-chat/transcript-blocks.js";

const ACP_OUTPUT = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
  JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: {
      sessionId: "abc",
      models: {
        currentModelId: "claude-sonnet-5.5",
        availableModels: [
          { modelId: "auto", name: "Auto", description: "Let Copilot pick the best model" },
          { modelId: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", description: "Versatile · Medium cost" },
          { modelId: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", description: "Duplicate" },
          { modelId: "claude-haiku-4.5", name: "Claude Haiku 4.5", description: "Lightweight · Low cost" },
          { modelId: "gpt-6-luna", name: "GPT-6 Luna", description: "Lightweight · Low cost" },
        ],
      },
      configOptions: [
        { id: "model", currentValue: "claude-sonnet-5.5" },
        {
          id: "reasoning_effort",
          currentValue: "xhigh",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }, { value: "max" }],
        },
      ],
    },
  }),
  JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    result: {
      configOptions: [{ id: "model", currentValue: "claude-haiku-4.5" }],
    },
  }),
  JSON.stringify({
    jsonrpc: "2.0",
    id: 4,
    result: {
      configOptions: [
        { id: "model", currentValue: "gpt-6-luna" },
        {
          id: "reasoning_effort",
          currentValue: "medium",
          options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
        },
      ],
    },
  }),
].join("\n");

test("parses availableModels and per-model efforts from copilot --acp output", () => {
  assert.deepEqual(parseCopilotModelsResponse(ACP_OUTPUT), [
    { id: "auto", label: "Auto", description: "Let Copilot pick the best model", efforts: [], defaultEffort: null },
    {
      id: "claude-sonnet-5.5",
      label: "Claude Sonnet 5.5",
      description: "Versatile · Medium cost",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "xhigh",
    },
    { id: "claude-haiku-4.5", label: "Claude Haiku 4.5", description: "Lightweight · Low cost", efforts: [], defaultEffort: null },
    {
      id: "gpt-6-luna",
      label: "GPT-6 Luna",
      description: "Lightweight · Low cost",
      efforts: ["none", "low", "medium", "high", "xhigh"],
      defaultEffort: "medium",
    },
  ]);
});

test("ignores malformed lines and empty output", () => {
  assert.deepEqual(parseCopilotModelsResponse("not json\n{}\n"), []);
  assert.deepEqual(parseCopilotModelsResponse(""), []);
});

test("normalizes display labels and efforts", () => {
  assert.equal(copilotModelId("Claude Sonnet 5.5"), "claude-sonnet-5.5");
  assert.equal(copilotModelId("Copilot Fusion"), "copilot-fusion");
  assert.equal(normalizeCopilotEffort("Extra High"), "xhigh");
  assert.equal(normalizeCopilotEffort("—"), null);
});

test("parses the highlighted row in Copilot's /model picker", () => {
  const screen = `
                           Context    Reasoning
   Recent models
 ❯ Claude Haiku 5.5 ✓      100K 936K  ← Extra High →
  ❯ claude-haiku-5.5
 ↑/↓ to navigate · ←/→ reasoning effort · enter to select · esc to cancel
`;
  assert.equal(isCopilotPickerOpen(screen), true);
  assert.deepEqual(parseCopilotHighlightedRow(screen), {
    label: "Claude Haiku 5.5",
    id: "claude-haiku-5.5",
    effort: "xhigh",
  });
});

test("applyCopilotModel uses /model <id> directly when model has no effort levels", async () => {
  const sent = [];
  const pressed = [];
  await applyCopilotModel({
    model: { id: "claude-haiku-4.5", label: "Claude Haiku 4.5", efforts: [] },
    effort: null,
    read: async () => "",
    keys: async (ks) => pressed.push(ks),
    send: async (cmd) => sent.push(cmd),
    wait: async () => {},
  });
  assert.deepEqual(sent, ["/model claude-haiku-4.5"]);
  assert.deepEqual(pressed, []);
});

test("applyCopilotModel drives the picker to select exact model and effort", async () => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const labels = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };
  let mode = "idle"; // idle | typed | picker
  let query = "";
  let rowIdx = 0;
  let effIdx = 1; // medium
  const rows = [
    { label: "Claude Sonnet 5.5", id: "claude-sonnet-5.5" },
    { label: "Claude Sonnet 5", id: "claude-sonnet-5" },
  ];
  const pressed = [];

  const render = () => {
    if (mode === "idle") return "┃\n ← open sidebar · / commands · tab next tab   Claude Haiku 5.5";
    if (mode === "typed") return "┃ /model\n ← open sidebar · / commands · tab next tab   Claude Haiku 5.5";
    const r = rows[rowIdx];
    return [
      "                           Context    Reasoning",
      ` ❯ ${r.label}       200K       ← ${labels[efforts[effIdx]]} →`,
      `  ❯ ${query}`,
      " ↑/↓ to navigate · ←/→ reasoning effort · enter to select · esc to cancel",
    ].join("\n");
  };

  await applyCopilotModel({
    model: { id: "claude-sonnet-5", label: "Claude Sonnet 5", efforts },
    effort: "xhigh",
    read: async () => render(),
    send: async () => {
      throw new Error("should not call send");
    },
    wait: async () => {},
    keys: async (ks) => {
      pressed.push(ks);
      if (ks.join("") === "/model") mode = "typed";
      else if (ks[0] === "enter" && mode === "typed") mode = "picker";
      else if (ks[0] === "down") rowIdx = Math.min(rows.length - 1, rowIdx + 1);
      else if (ks[0] === "right") effIdx = Math.min(efforts.length - 1, effIdx + 1);
      else if (ks[0] === "left") effIdx = Math.max(0, effIdx - 1);
      else if (ks[0] === "enter" && mode === "picker") mode = "idle";
      else if (mode === "picker") query += ks.join("");
    },
  });

  assert.equal(mode, "idle");
  assert.equal(rows[rowIdx].id, "claude-sonnet-5");
  assert.equal(efforts[effIdx], "xhigh");
  assert.ok(pressed.some((ks) => ks[0] === "down"));
  assert.equal(pressed.filter((ks) => ks[0] === "right").length, 2);
});

test("parseScreenModel extracts Copilot effort from Model changed line when matching footer", () => {
  const screen = `
 ● Model changed from GitHub Copilot • Kimi K3 (high) to GitHub Copilot • Claude Haiku 5.5 (xhigh) (936K context) for this session
 ← open sidebar · Autopilot · / commands · tab next tab                               Claude Haiku 5.5
`;
  assert.deepEqual(parseScreenModel(screen, "copilot"), { model: "Claude Haiku 5.5", effort: "xhigh" });

  const mismatched = `
 ● Model changed from GitHub Copilot • Kimi K3 (high) to GitHub Copilot • Claude Haiku 5.5 (xhigh) for this session
 ← open sidebar · Autopilot · / commands · tab next tab                               GPT-6 Luna
`;
  assert.deepEqual(parseScreenModel(mismatched, "copilot"), { model: "GPT-6 Luna", effort: null });
});
