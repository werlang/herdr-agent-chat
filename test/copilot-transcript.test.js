import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A functional `herdr` mock: exec really runs commands (the reader's
// locate/tail path is exercised for real), with HOME pointed at a temp
// tree so the python locator scans the fixture, not the user's sessions.
const HERDR_MOCK = `
import { execFile } from "node:child_process";
export function hc(args) {
  if (args?.[0] === "get") return { code: 0, stdout: JSON.stringify({ foreground: { pid: 0 } }) };
  return { code: 0, stdout: "" };
}
export function exec(cmd, args = []) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: globalThis.__copilotHome || process.env.HOME };
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, env }, (err, stdout) => {
      resolve({ code: err ? 1 : 0, stdout: stdout || "" });
    });
  });
}
export function home() { return globalThis.__copilotHome || ""; }
export function readTextFile() { return ""; }
export function terminals() { return globalThis.__copilotTerminals || []; }
export function agents() { return []; }
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") {
      return { url: "data:text/javascript," + encodeURIComponent(HERDR_MOCK), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { CopilotTranscript, ingestCopilotEntry, copilotModelLabel } = await import("../mods/agent-chat/copilot-transcript.js");
const { itemsToBlocks, parseScreenModel } = await import("../mods/agent-chat/transcript-blocks.js");

/** A fresh ingest state, shaped like the reader's own fields. */
function state() {
  return { items: [], tools: new Map(), completeCalls: new Set(), model: null, effort: null, sessionId: null };
}

/** One turn: prompt, a bash call, a failing view call, then the answer. */
function feedTurn(s) {
  const events = [
    { type: "session.start", data: { sessionId: "s1", selectedModel: "gpt-5.6-luna", reasoningEffort: "xhigh" } },
    { type: "user.message", data: { content: "check status" } },
    {
      type: "assistant.message",
      data: {
        content: "Checking.",
        toolRequests: [
          { toolCallId: "c1", name: "bash", arguments: { command: "git status", description: "Check git" } },
        ],
      },
    },
    { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "git status" } } },
    { type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "clean tree" } } },
    { type: "tool.execution_start", data: { toolCallId: "c2", toolName: "view", arguments: { path: "/repo/README.md", view_range: [1, 5] } } },
    { type: "tool.execution_complete", data: { toolCallId: "c2", success: false, error: { message: "view_range out of bounds" } } },
    { type: "assistant.message", data: { content: "All clean.", toolRequests: [] } },
  ];
  for (const e of events) ingestCopilotEntry(s, e);
}

test("copilotModelLabel prettifies model ids the way the TUI names them", () => {
  assert.equal(copilotModelLabel("gpt-5.6-luna"), "GPT-5.6 Luna");
  assert.equal(copilotModelLabel("mai-code-2-flash"), "MAI Code 2 Flash");
  assert.equal(copilotModelLabel("claude-sonnet-4.5"), "Claude Sonnet 4.5");
  assert.equal(copilotModelLabel("fusion"), "Fusion");
  assert.equal(copilotModelLabel(null), null);
});

test("ingest builds user, grouped tools and assistant blocks in order", () => {
  const s = state();
  feedTurn(s);
  assert.equal(s.model, "gpt-5.6-luna");
  assert.equal(s.effort, "xhigh");

  const blocks = itemsToBlocks(s.items, false);
  assert.deepEqual(blocks.map((b) => b.type), ["user", "assistant", "tool_group", "assistant"]);
  assert.equal(blocks[0].text, "check status");
  assert.equal(blocks[1].text, "Checking.");

  const group = blocks[2];
  assert.equal(group.count, 2);
  assert.equal(group.hasFailure, true);
  assert.ok(group.tools[0].title.includes("bash"), group.tools[0].title);
  assert.equal(group.tools[0].detail, "clean tree");
  assert.equal(group.tools[0].status, "done");
  assert.equal(group.tools[1].name, "view");
  assert.equal(group.tools[1].status, "error");
  assert.ok(group.tools[1].detail.includes("view_range out of bounds"));

  assert.equal(blocks[3].text, "All clean.");
});

test("a tool whose start was cut from the tail still completes by call id", () => {
  const s = state();
  ingestCopilotEntry(s, {
    type: "tool.execution_complete",
    data: { toolCallId: "c9", success: true, result: { content: "late result" } },
  });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].type, "tool");
  assert.equal(s.items[0].detail, "late result");
  assert.equal(s.items[0].status, "done");
});

test("model and effort changes become notices; the baseline does not", () => {
  const s = state();
  feedTurn(s);
  ingestCopilotEntry(s, {
    type: "session.model_change",
    data: { newModel: "gpt-5.4", previousModel: "gpt-5.6-luna", reasoningEffort: "high", previousReasoningEffort: "xhigh" },
  });
  const notices = s.items.filter((i) => i.type === "notice");
  assert.deepEqual(notices.map((n) => n.text), ["Model set to GPT-5.4", "Effort set to high"]);
  assert.equal(s.model, "gpt-5.4");
  assert.equal(s.effort, "high");
});

test("harness XML is stripped from user turns without losing the ask", () => {
  const s = state();
  ingestCopilotEntry(s, {
    type: "user.message",
    data: { content: "<current_datetime>2026-08-14</current_datetime>\n\ninspect repo" },
  });
  // <current_datetime> is not a stripped harness tag; the typed ask survives.
  assert.ok(s.items[0].text.includes("inspect repo"));

  const s2 = state();
  ingestCopilotEntry(s2, {
    type: "user.message",
    data: { content: "<system-reminder>secret</system-reminder>\nreal ask" },
  });
  assert.equal(s2.items[0].text, "real ask");
});

test("apply_patch string arguments keep their patch for file stats", () => {
  const s = state();
  ingestCopilotEntry(s, {
    type: "tool.execution_start",
    data: {
      toolCallId: "p",
      toolName: "apply_patch",
      arguments: "*** Begin Patch\n*** Update File: a.js\n@@\n-a\n+b\n*** End Patch",
    },
  });
  ingestCopilotEntry(s, {
    type: "tool.execution_complete",
    data: { toolCallId: "p", success: true, result: { content: "ok" } },
  });
  assert.equal(s.items[0].action, "edit");
  assert.deepEqual(s.items[0].changedFiles, ["a.js"]);
});

test("an autopilot turn ends with its task_complete summary as the reply", () => {
  const s = state();
  const summary = "Fixed it.\n\nTests pass.";
  for (const e of [
    { type: "user.message", data: { content: "fix it" } },
    { type: "tool.execution_start", data: { toolCallId: "p", toolName: "apply_patch", arguments: "*** Begin Patch\n*** Update File: a.js\n@@\n-a\n+b\n*** End Patch" } },
    { type: "tool.execution_complete", data: { toolCallId: "p", success: true, result: { content: "ok" } } },
    { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "d", name: "task_complete", arguments: { summary } }] } },
    { type: "tool.execution_start", data: { toolCallId: "d", toolName: "task_complete", arguments: { summary } } },
    { type: "tool.execution_complete", data: { toolCallId: "d", success: true, result: { content: summary } } },
    { type: "session.task_complete", data: { summary, success: true } },
  ]) ingestCopilotEntry(s, e);
  assert.deepEqual(s.items.map((i) => i.type), ["user", "tool", "assistant"]);
  const reply = itemsToBlocks(s.items, false).at(-1);
  assert.equal(reply.text, summary);
  assert.deepEqual(reply.changedFiles, ["a.js"]);
  assert.deepEqual([reply.changes[0].added, reply.changes[0].removed], [1, 1]);
});

test("a completion summary already given as the reply is not repeated", () => {
  const s = state();
  ingestCopilotEntry(s, { type: "assistant.message", data: { content: "Done." } });
  ingestCopilotEntry(s, { type: "session.task_complete", data: { summary: "Done.", success: true } });
  assert.equal(s.items.length, 1);
});

test("subagent conversations and injected user messages stay out of the feed", () => {
  const s = state();
  for (const e of [
    { type: "user.message", data: { content: "real ask" } },
    { type: "user.message", data: { content: "typed", source: "user" } },
    { type: "user.message", data: { content: "skill text", source: "skill-testing" } },
    { type: "user.message", data: { content: "<system_notification>x</system_notification>", source: "system" } },
    { type: "user.message", agentId: "call_1", data: { content: "Find snippets", source: "agent-s1" } },
    { type: "assistant.message", agentId: "call_1", data: { content: "Found them" } },
    { type: "tool.execution_start", agentId: "call_1", data: { toolCallId: "x", toolName: "view", arguments: { path: "a" } } },
    { type: "session.model_change", agentId: "call_1", data: { newModel: "copilot-search-a" } },
  ]) ingestCopilotEntry(s, e);
  assert.deepEqual(s.items, [{ type: "user", text: "real ask" }, { type: "user", text: "typed" }]);
  assert.equal(s.model, null);
});

test("an unlocated session refreshes to an empty feed, not the raw screen", async () => {
  globalThis.__copilotHome = await mkdtemp(join(tmpdir(), "copilot-test-home-"));
  globalThis.__copilotTerminals = [];
  const tr = new CopilotTranscript("t-missing");
  const result = await tr.refresh(false);
  assert.deepEqual(result.blocks, []);
});

test("refresh locates a session journal on disk and follows appends", async () => {
  const root = await mkdtemp(join(tmpdir(), "copilot-test-"));
  const home = join(root, "home");
  const work = join(root, "work");
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const sessionDir = join(home, ".copilot", "session-state", sessionId);
  await mkdir(sessionDir, { recursive: true });
  await mkdir(work, { recursive: true });
  const created = "2026-01-01T00:00:00.000Z";
  await writeFile(
    join(sessionDir, "workspace.yaml"),
    `id: ${sessionId}\ncwd: ${work}\ncreated_at: ${created}\n`
  );
  const events = [
    { type: "session.start", data: { sessionId, selectedModel: "gpt-5.6-luna", reasoningEffort: "xhigh" } },
    { type: "user.message", data: { content: "check status" } },
    { type: "assistant.message", data: { content: "All clean.", toolRequests: [] } },
  ];
  const journal = join(sessionDir, "events.jsonl");
  await writeFile(journal, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  globalThis.__copilotHome = home;
  globalThis.__copilotTerminals = [
    { address: "t-test", cwd: work, created_ms: Date.parse(created) - 2000 },
  ];

  const tr = new CopilotTranscript("t-test");
  const first = await tr.refresh(false);
  assert.deepEqual(first.blocks.map((b) => b.type), ["user", "assistant"]);
  assert.equal(first.blocks[0].text, "check status");
  assert.equal(tr.sessionId, sessionId);
  assert.equal(tr.modelLabel, "GPT-5.6 Luna");

  const more = { type: "assistant.message", data: { content: "Appended reply.", toolRequests: [] } };
  await writeFile(journal, events.map((e) => JSON.stringify(e)).join("\n") + "\n" + JSON.stringify(more) + "\n");
  const second = await tr.refresh(false);
  assert.equal(second.blocks.at(-1).text, "Appended reply.");
});

test("the reader never calls fs APIs Herdr does not provide", async () => {
  const src = await readFile(new URL("../mods/agent-chat/copilot-transcript.js", import.meta.url), "utf8");
  assert.ok(!/from "fs\/promises"/.test(src), "imports fs/promises");
  assert.ok(!/\bfs\.\w+\s*\(/.test(src), "calls fs.*");
});

test("parseScreenModel reads Copilot's footer model names", () => {
  assert.deepEqual(
    parseScreenModel("┃ /permissions\n╹▀▀▀\n Interactive · Assisted Permissions · /help show help    Copilot Fusion", "copilot"),
    { model: "Copilot Fusion", effort: null }
  );
  assert.deepEqual(
    parseScreenModel("· / commands    GPT-5.6 Luna", "copilot"),
    { model: "GPT-5.6 Luna", effort: null }
  );
  assert.deepEqual(
    parseScreenModel(
      "← open sidebar · Interactive · Assisted Permissions · / commands · ? help · tab next tab    MAI Code 2 Flash",
      "copilot"
    ),
    { model: "MAI Code 2 Flash", effort: null }
  );
  assert.equal(parseScreenModel("no footer here", "copilot"), null);
});
