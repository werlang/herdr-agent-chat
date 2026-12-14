import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyTool, summarizeToolGroup, toolGroupActionLabel, itemsToBlocks } from "../mods/agent-chat/transcript-blocks.js";

test("new tool categories: listings, sub-agents, plans, and glob as a code search", () => {
  assert.equal(classifyTool("LS").action, "list");
  assert.equal(classifyTool("list_dir").action, "list");
  assert.equal(classifyTool("Task").action, "agent");
  assert.equal(classifyTool("TodoWrite").action, "plan");
  assert.equal(classifyTool("update_plan").action, "plan");
  assert.equal(classifyTool("Glob").action, "code-search");
  assert.equal(classifyTool("Read").action, "read");
});

test("labels have a settled and a live form", () => {
  assert.equal(toolGroupActionLabel("command", 1), "Ran 1 command");
  assert.equal(toolGroupActionLabel("command", 2, true), "Running 2 commands");
  assert.equal(toolGroupActionLabel("list", 3), "Listed 3 directories");
  assert.equal(toolGroupActionLabel("agent", 1, true), "Running 1 agent");
  assert.equal(toolGroupActionLabel("plan", 1), "Updated the plan");
  assert.equal(toolGroupActionLabel("unknown-kind", 2), "Used 2 tools");
});

test("a running call puts its own clause in the present tense", () => {
  const tools = [
    { name: "Read", status: "done" },
    { name: "Read", status: "done" },
    { name: "Bash", status: "running" },
  ];
  assert.equal(summarizeToolGroup(tools).summary, "Read 2 files and running 1 command");
  tools[2].status = "done";
  assert.equal(summarizeToolGroup(tools).summary, "Read 2 files and ran 1 command");
});

test("a running clause makes the sentence even below the priority cut", () => {
  const tools = [
    { name: "Bash", status: "done" },
    { name: "Edit", status: "done", input: { file_path: "a" } },
    { name: "WebSearch", status: "running" },
  ];
  assert.match(summarizeToolGroup(tools).summary, /searching the web/);
});

test("a running tool group uses present tense, then past tense once done", () => {
  const items = (status) => [
    { type: "user", text: "go", turn: 1 },
    { type: "thought", text: "checking", status: "done", turn: 2 },
    { type: "tool", name: "bash", input: { command: "ls" }, status, turn: 2, workedMs: 4000 },
    { type: "assistant", text: "ok", turn: 2, workedMs: 4000 },
  ];
  const live = itemsToBlocks(items("running"), true).find((b) => b.type === "tool_group");
  assert.equal(live.summary, "Running 1 command");
  assert.equal(live.status, "running");
  const done = itemsToBlocks(items("done"), false).find((b) => b.type === "tool_group");
  assert.equal(done.summary, "Ran 1 command");
  assert.equal(done.status, "done");
});

test("Antigravity, Claude and Copilot tool names land in their categories", () => {
  assert.equal(classifyTool("view_file").action, "read");
  assert.equal(classifyTool("write_to_file").action, "edit");
  assert.equal(classifyTool("read_url_content").action, "search");
  assert.equal(classifyTool("browser_subagent").action, "agent");
  assert.equal(classifyTool("ExitPlanMode").action, "plan");
  assert.equal(classifyTool("file_search").action, "code-search");
  assert.equal(classifyTool("", {}, "Listed 4 directories").action, "list");
  assert.equal(classifyTool("", {}, "Glob · **/*.js").action, "code-search");
});
