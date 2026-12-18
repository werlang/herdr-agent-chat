import assert from "node:assert/strict";
import test from "node:test";

import { wrapHandoffPrompt, unwrapHandoffPrompt } from "../mods/agent-chat/portable-handoff.js";
import {
  appendGeneration,
  composeConversationBlocks,
  createConversation,
  loadConversation,
  promoteTerminalConversation,
} from "../mods/agent-chat/conversation-store.js";
import { readLastSelection } from "../mods/agent-chat/unified-catalog.js";
import { submittedPrompt } from "../mods/agent-chat/pending-message.js";
import {
  cancelPendingSwitch,
  closeOwnedTerminals,
  createPendingSwitch,
  pendingSwitchReady,
  planPromptRoute,
  resolveSpaceFolder,
  routePrompt,
} from "../mods/agent-chat/harness-router.js";

function memoryStorage() {
  const data = new Map();
  return {
    data,
    get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    set(key, value) {
      data.set(key, value);
    },
  };
}

function fakeExec(overrides = {}) {
  const calls = [];
  let getIndex = 0;
  const options = {
    address: "t2",
    states: [{ state: "live", status: { state: "idle" } }],
    runCode: 0,
    writeCode: 0,
    sessionId: "ses_router1",
    ...overrides,
  };
  const exec = async (command, args = [], execOptions = {}) => {
    calls.push({ command, args: [...args], options: execOptions });
    if (options.handler) {
      const custom = await options.handler(command, args, execOptions, calls);
      if (custom !== undefined) return custom;
    }
    if (command === "mktemp") {
      return { code: 0, stdout: "/tmp/herdr-handoff.router1/\n", stderr: "" };
    }
    if (command === "sh" && args[0] === "-c") {
      return {
        code: options.writeCode,
        stdout: "",
        stderr: options.writeCode ? "write failed" : "",
      };
    }
    if (command === "opencode" && args[0] === "api") {
      return { code: 0, stdout: JSON.stringify({ data: { id: options.sessionId } }), stderr: "" };
    }
    if (command === "hc" && args[0] === "run") {
      if (options.runCode) return { code: options.runCode, stdout: "", stderr: "spawn failed" };
      return {
        code: 0,
        stdout: JSON.stringify({ address: options.address, state: "live" }),
        stderr: "",
      };
    }
    if (command === "hc" && args[0] === "get") {
      const state =
        typeof options.states === "function"
          ? options.states(getIndex++)
          : options.states[Math.min(getIndex++, options.states.length - 1)];
      if (state instanceof Error) throw state;
      return { code: 0, stdout: JSON.stringify(state), stderr: "" };
    }
    if (command === "hc" && (args[0] === "kill" || args[0] === "rm")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
  };
  return { exec, calls, options };
}

test("agnostic first prompt spawns the selected harness and attaches generation 0 owned", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec();
  const conversation = createConversation({ id: "conv-agnostic", cwd: "/work/app" });
  const delivered = [];
  const result = await routePrompt({
    conversation,
    terminal: null,
    selection: {
      harness: "claude-code",
      modelId: "claude-opus-5-5",
      modelLabel: "Claude Opus 5.5",
      effort: "high",
    },
    prompt: "Hello from agnostic mode",
    cwd: "/work/app",
    exec,
    storage,
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "spawn");
  assert.equal(result.terminal, "t2");
  assert.equal(result.conversation.id, "conv-agnostic");
  assert.equal(result.conversation.generations.length, 1);
  const gen = result.conversation.generations[0];
  assert.equal(gen.harness, "claude-code");
  assert.equal(gen.modelId, "claude-opus-5-5");
  assert.equal(gen.modelLabel, "Claude Opus 5.5");
  assert.equal(gen.effort, "high");
  assert.equal(gen.terminal, "t2");
  assert.equal(gen.owned, true);
  assert.deepEqual(delivered, [
    {
      terminal: "t2",
      prompt: "Hello from agnostic mode",
      cleanPrompt: "Hello from agnostic mode",
      mode: "spawn",
      conversation: result.conversation,
      selection: result.selection,
    },
  ]);

  const runCall = calls.find((call) => call.command === "hc" && call.args[0] === "run");
  assert.ok(runCall);
  assert.deepEqual(runCall.args, [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--outlive-parent",
    "--keep",
    "--cwd",
    "/work/app",
    "--",
    "claude",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "high",
  ]);

  assert.deepEqual(await loadConversation(storage, "conv-agnostic"), result.conversation);
  assert.deepEqual(await readLastSelection(storage, null), {
    harness: "claude-code",
    modelId: "claude-opus-5-5",
    providerID: null,
    effort: "high",
  });
});

test("same-harness staged model/effort applies the native switch and persists selection", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec();
  const conversation = promoteTerminalConversation({
    id: "conv-native",
    terminal: "t1",
    harness: "claude-code",
    modelId: "claude-opus-5-5",
    modelLabel: "Claude Opus 5.5",
    effort: "high",
  });
  const switched = [];
  const delivered = [];
  const result = await routePrompt({
    conversation,
    terminal: "t1",
    selection: {
      harness: "claude-code",
      modelId: "claude-sonnet-5-5",
      modelLabel: "Claude Sonnet 5.5",
      effort: "xhigh",
    },
    prompt: "Use Sonnet now",
    currentHarness: "claude-code",
    currentStatus: "idle",
    exec,
    storage,
    applyNativeSwitch: async (payload) => switched.push(payload),
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "native");
  assert.equal(result.changed, true);
  assert.equal(switched.length, 1);
  assert.equal(switched[0].harness, "claude-code");
  assert.equal(switched[0].selection.modelId, "claude-sonnet-5-5");
  assert.equal(switched[0].selection.effort, "xhigh");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].mode, "native");
  assert.equal(delivered[0].prompt, "Use Sonnet now");
  assert.equal(calls.length, 0, "native switch never spawns or runs hc");

  assert.equal(result.conversation.generations[0].modelId, "claude-sonnet-5-5");
  assert.equal(result.conversation.generations[0].effort, "xhigh");
  assert.deepEqual(await readLastSelection(storage, null), {
    harness: "claude-code",
    modelId: "claude-sonnet-5-5",
    providerID: null,
    effort: "xhigh",
  });

  const unchanged = planPromptRoute({
    conversation: result.conversation,
    terminal: "t1",
    selection: {
      harness: "claude-code",
      modelId: "claude-sonnet-5-5",
      effort: "xhigh",
    },
    currentHarness: "claude-code",
  });
  assert.equal(unchanged.kind, "native");
  assert.equal(unchanged.changed, false);
});

test("cross-harness handoff writes the artifact, spawns, appends a seam and sends the wrapped prompt", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec();
  const conversation = promoteTerminalConversation({
    id: "conv-handoff",
    terminal: "t1",
    harness: "claude-code",
    modelId: "claude-opus-5-5",
    modelLabel: "Opus 5.5",
    effort: "high",
    owned: false,
  });
  const activeBlocks = [
    { type: "user", text: "Build the router" },
    { type: "assistant", text: "Router built." },
  ];
  const delivered = [];
  const statuses = [];
  const result = await routePrompt({
    conversation,
    terminal: "t1",
    selection: {
      harness: "codex",
      modelId: "gpt-5.4",
      modelLabel: "Codex GPT-5.4",
      effort: "high",
    },
    prompt: "Continue from here",
    currentHarness: "claude-code",
    currentStatus: "idle",
    blocks: activeBlocks,
    frozenBlocks: activeBlocks,
    previousRef: "t1 — herdr · claude-code idle · hc: get/read/send/wait t1",
    cwd: "/work/app",
    exec,
    storage,
    onStatus: (status) => statuses.push(status),
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "handoff");
  assert.equal(result.terminal, "t2");
  assert.equal(result.conversation.generations.length, 2);
  const previous = result.conversation.generations[0];
  const next = result.conversation.generations[1];
  assert.equal(previous.owned, false);
  assert.equal(previous.terminal, "t1");
  assert.deepEqual(previous.frozenBlocks, activeBlocks);
  assert.equal(next.owned, true);
  assert.equal(next.harness, "codex");
  assert.equal(next.modelId, "gpt-5.4");
  assert.equal(next.modelLabel, "Codex GPT-5.4");
  assert.equal(next.terminal, "t2");
  assert.equal(next.seam.fromHarness, "claude-code");
  assert.equal(next.seam.fromModel, "Opus 5.5");
  assert.equal(next.seam.toHarness, "codex");
  assert.equal(next.seam.toModel, "Codex GPT-5.4");
  assert.equal(next.seam.fromTerminal, "t1");
  assert.equal(next.seam.handoffPath, "/tmp/herdr-handoff.router1/handoff.md");
  assert.match(next.seam.digestPreview, /Build the router|Handoff context/);

  const composed = composeConversationBlocks(result.conversation, []);
  assert.equal(composed.some((block) => block.type === "seam"), true);
  assert.equal(composed.filter((block) => block.type === "seam")[0].fromTerminal, "t1");

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].mode, "handoff");
  assert.equal(delivered[0].terminal, "t2");
  assert.match(delivered[0].prompt, /^<handoff-context /);
  assert.equal(unwrapHandoffPrompt(delivered[0].prompt).prompt, "Continue from here");
  assert.equal(unwrapHandoffPrompt(delivered[0].prompt).meta.handoffPath, "/tmp/herdr-handoff.router1/handoff.md");
  assert.equal(statuses.some((status) => status.message === "Starting Codex…"), true);

  const spawnCall = calls.find((call) => call.command === "hc" && call.args[0] === "run");
  assert.ok(spawnCall);
  assert.deepEqual(spawnCall.args, [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--outlive-parent",
    "--keep",
    "--cwd",
    "/work/app",
    "--",
    "codex",
    "-m",
    "gpt-5.4",
    "-c",
    'model_reasoning_effort="high"',
  ]);
  const tempCall = calls.find((call) => call.command === "mktemp");
  assert.ok(tempCall);
  assert.deepEqual(tempCall.options, { on: null });

  assert.deepEqual(await loadConversation(storage, "conv-handoff"), result.conversation);
  assert.deepEqual(await readLastSelection(storage, null), {
    harness: "codex",
    modelId: "gpt-5.4",
    providerID: null,
    effort: "high",
  });
  assert.equal(submittedPrompt(delivered[0].prompt).body, "Continue from here");
});

test("busy cross-harness switch queues until the current harness settles and can be cancelled", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec();
  const conversation = promoteTerminalConversation({
    id: "conv-busy",
    terminal: "t1",
    harness: "claude-code",
    modelId: "opus",
    modelLabel: "Opus",
    effort: "high",
  });
  const selection = { harness: "codex", modelId: "gpt-5.4", modelLabel: "Codex GPT-5.4", effort: "high" };
  const delivered = [];
  const result = await routePrompt({
    conversation,
    terminal: "t1",
    selection,
    prompt: "Switch when ready",
    contextSuffix: "\n\n<context>\nfile: a.js\n</context>",
    currentHarness: "claude-code",
    currentStatus: "working",
    exec,
    storage,
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "queued");
  assert.equal(calls.length, 0);
  assert.equal(delivered.length, 0);
  assert.equal(result.message, "Waiting for Claude Code to finish before switching to Codex…");
  assert.deepEqual(result.pendingSwitch, {
    target: selection,
    prompt: "Switch when ready",
    attachments: null,
    contextSuffix: "\n\n<context>\nfile: a.js\n</context>",
  });
  assert.equal(pendingSwitchReady("working"), false);
  assert.equal(pendingSwitchReady("blocked"), false);
  assert.equal(pendingSwitchReady("idle"), true);
  assert.equal(pendingSwitchReady("done"), true);
  assert.equal(pendingSwitchReady("error"), true);
  assert.equal(cancelPendingSwitch(), null);
  assert.deepEqual(createPendingSwitch({ target: selection, prompt: "x" }), {
    target: selection,
    prompt: "x",
    attachments: null,
    contextSuffix: "",
  });

  // Once the switch is explicitly forced (Stop & switch / settled flush), it executes.
  const forced = await routePrompt({
    conversation,
    terminal: "t1",
    selection,
    prompt: "Switch when ready",
    currentHarness: "claude-code",
    currentStatus: "idle",
    skipBusyWait: true,
    exec,
    storage,
    deliver: async (payload) => delivered.push(payload),
  });
  assert.equal(forced.action, "handoff");
  assert.equal(delivered.length, 1);
});

test("boot blocked peeks the new terminal once after persisting and keeps waiting for readiness", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec({
    states: [
      { state: "live", status: { state: "blocked" } },
      { state: "live", status: { state: "blocked" } },
      { state: "live", status: { state: "blocked" } },
      { state: "live", status: { state: "idle" } },
    ],
  });
  const peeked = [];
  const blocked = [];
  const delivered = [];
  let clock = 0;
  const result = await routePrompt({
    conversation: createConversation({ id: "conv-blocked", cwd: "/work/app" }),
    terminal: null,
    selection: { harness: "codex", modelId: "gpt-5.4", effort: "high" },
    prompt: "Start after trust prompt",
    cwd: "/work/app",
    exec,
    storage,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    pollMs: 1_500,
    blockedPeekDelayMs: 3_000,
    run: (name, args) => {
      peeked.push({ name, args });
      return null;
    },
    onBlocked: (payload) => blocked.push(payload),
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "spawn");
  assert.equal(delivered.length, 1);
  assert.deepEqual(peeked, [{ name: "terminal.peek", args: { terminal: "t2" } }]);
  assert.equal(blocked.length, 1);
  assert.equal(calls.filter((call) => call.command === "hc" && call.args[0] === "get").length, 4);
});

test("transient boot blocked does not peek when harness becomes ready before delay", async () => {
  const storage = memoryStorage();
  const { exec } = fakeExec({
    states: [
      { state: "live", status: { state: "blocked" } },
      { state: "live", status: { state: "idle" } },
    ],
  });
  const peeked = [];
  const blocked = [];
  let clock = 0;
  const result = await routePrompt({
    conversation: createConversation({ id: "conv-transient-blocked", cwd: "/work/app" }),
    terminal: null,
    selection: { harness: "antigravity", modelId: "gemini-4-neon", effort: "low" },
    prompt: "Start cleanly",
    cwd: "/work/app",
    exec,
    storage,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    pollMs: 400,
    blockedPeekDelayMs: 3_000,
    run: (name, args) => {
      peeked.push({ name, args });
      return null;
    },
    onBlocked: (payload) => blocked.push(payload),
    deliver: async () => {},
  });

  assert.equal(result.action, "spawn");
  assert.deepEqual(peeked, []);
  assert.equal(blocked.length, 0);
});

test("boot failure cleans up the new terminal, keeps the previous harness and restores the draft", async () => {
  const storage = memoryStorage();
  let clock = 0;
  const { exec, calls } = fakeExec({
    address: "t9",
    states: [{ state: "live", status: { state: "working" } }],
  });
  const conversation = promoteTerminalConversation({
    id: "conv-fail",
    terminal: "t1",
    harness: "claude-code",
    modelId: "opus",
    modelLabel: "Opus",
    owned: false,
  });
  const fallbacks = [];
  const delivered = [];
  const result = await routePrompt({
    conversation,
    terminal: "t1",
    selection: { harness: "codex", modelId: "gpt-5.4", modelLabel: "Codex GPT-5.4", effort: "high" },
    prompt: "Keep my draft",
    currentHarness: "claude-code",
    currentStatus: "idle",
    blocks: [{ type: "user", text: "Earlier prompt" }],
    exec,
    storage,
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 300,
    pollMs: 100,
    onFallback: (payload) => fallbacks.push(payload),
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "failed");
  assert.equal(result.terminal, "t1");
  assert.equal(result.draft, "Keep my draft");
  assert.equal(result.conversation, conversation);
  assert.equal(result.conversation.generations.length, 1);
  assert.equal(fallbacks.length, 1);
  assert.equal(delivered.length, 0);
  assert.match(String(result.error?.message || result.error), /Timed out waiting/);

  const kill = calls.filter((call) => call.command === "hc" && call.args[0] === "kill");
  const rm = calls.filter((call) => call.command === "hc" && call.args[0] === "rm");
  assert.deepEqual(kill.map((call) => call.args), [["kill", "t9"]]);
  assert.deepEqual(rm.map((call) => call.args), [["rm", "t9"]]);
  assert.equal(calls.some((call) => call.command === "hc" && call.args[0] === "get" && call.args[1] === "t1"), false);
  assert.equal(await loadConversation(storage, "conv-fail"), null);
});

test("close() kills and removes only owned terminals and never an external terminal", async () => {
  const { exec, calls } = fakeExec();
  let conversation = promoteTerminalConversation({
    id: "conv-close",
    terminal: "t1",
    harness: "claude-code",
    owned: false,
  });
  conversation = appendGeneration(conversation, {
    harness: "codex",
    modelId: "gpt-5.4",
    terminal: "t2",
    owned: true,
  });
  conversation = appendGeneration(conversation, {
    harness: "opencode",
    modelId: "glm-5.3",
    terminal: "t3",
    owned: true,
  });
  conversation = appendGeneration(conversation, {
    harness: "claude-code",
    modelId: "sonnet",
    terminal: "t2",
    owned: true,
  });

  const owned = await closeOwnedTerminals({ exec, conversation });
  assert.deepEqual(owned, ["t2", "t3"]);
  assert.deepEqual(
    calls.map((call) => [call.command, call.args]),
    [
      ["hc", ["kill", "t2"]],
      ["hc", ["rm", "t2"]],
      ["hc", ["kill", "t3"]],
      ["hc", ["rm", "t3"]],
    ]
  );
  assert.equal(calls.some((call) => call.args.includes("t1")), false);
});

test("remote selection propagates { on } to OpenCode pre-creation, hc run --on and handoff artifact writes", async () => {
  const storage = memoryStorage();
  const { exec, calls } = fakeExec({
    address: "rpi5/t9",
    states: [{ state: "live", status: { state: "idle" } }],
  });
  const delivered = [];
  const result = await routePrompt({
    conversation: createConversation({ id: "conv-remote", machine: "rpi5", cwd: "/home/app" }),
    terminal: null,
    selection: {
      harness: "opencode",
      modelId: "glm-5.3",
      modelLabel: "GLM 5.3",
      providerID: "opencode-go",
      effort: "high",
    },
    prompt: "Run remote",
    machine: "rpi5",
    cwd: "/home/app",
    exec,
    storage,
    deliver: async (payload) => delivered.push(payload),
  });

  assert.equal(result.action, "spawn");
  assert.equal(result.terminal, "rpi5/t9");
  assert.equal(result.conversation.generations[0].sessionRef, "ses_router1");
  assert.equal(result.conversation.machine, "rpi5");

  const apiCall = calls.find((call) => call.command === "opencode" && call.args[0] === "api");
  assert.ok(apiCall);
  assert.deepEqual(apiCall.options, { on: "rpi5" });
  assert.equal(apiCall.args[3], "POST");
  assert.equal(apiCall.args[4], "/api/session");
  const body = JSON.parse(apiCall.args[2]);
  assert.deepEqual(body, {
    model: { id: "glm-5.3", providerID: "opencode-go", variant: "high" },
    location: { directory: "/home/app" },
  });

  const runCall = calls.find((call) => call.command === "hc" && call.args[0] === "run");
  assert.ok(runCall);
  assert.ok(runCall.args.includes("--on"));
  assert.equal(runCall.args[runCall.args.indexOf("--on") + 1], "rpi5");
  assert.equal(runCall.args[runCall.args.indexOf("--cwd") + 1], "/home/app");
  assert.deepEqual(runCall.args.slice(-3), ["opencode", "--session", "ses_router1"]);
  assert.deepEqual(await readLastSelection(storage, "rpi5"), {
    harness: "opencode",
    modelId: "glm-5.3",
    providerID: "opencode-go",
    effort: "high",
  });
  assert.equal(delivered.length, 1);

  // Remote handoff artifact writes receive { on: "rpi5" } as well.
  const remoteConv = promoteTerminalConversation({
    id: "conv-remote-handoff",
    terminal: "rpi5/t9",
    harness: "opencode",
    modelId: "glm-5.3",
    modelLabel: "GLM 5.3",
    owned: false,
  });
  const handoff = await routePrompt({
    conversation: remoteConv,
    terminal: "rpi5/t9",
    selection: { harness: "codex", modelId: "gpt-5.4", modelLabel: "Codex GPT-5.4", effort: "high" },
    prompt: "Continue remotely",
    currentHarness: "opencode",
    machine: "rpi5",
    cwd: "/home/app",
    blocks: [{ type: "user", text: "Remote prior turn" }],
    exec,
    storage,
    deliver: async () => {},
  });
  assert.equal(handoff.action, "handoff");
  const artifactCalls = calls.filter(
    (call) => call.command === "mktemp" || (call.command === "sh" && call.args[0] === "-c")
  );
  assert.ok(artifactCalls.length >= 2);
  for (const call of artifactCalls) assert.deepEqual(call.options, { on: "rpi5" });
  const remoteSpawn = calls.filter((call) => call.command === "hc" && call.args[0] === "run").at(-1);
  assert.equal(remoteSpawn.args[remoteSpawn.args.indexOf("--on") + 1], "rpi5");
});

test("wrapHandoffPrompt round-trips through submittedPrompt for clean acknowledgement", () => {
  const wrapped = wrapHandoffPrompt({
    userPrompt: "Clean user question",
    digest: "# Handoff context",
    previousRef: "t1 — old",
    handoffPath: "/tmp/h/handoff.md",
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  assert.equal(submittedPrompt(wrapped).body, "Clean user question");
  assert.equal(unwrapHandoffPrompt(wrapped).prompt, "Clean user question");
});

test("resolveSpaceFolder prefers pinned location, then live space pane cwd, then space.folder", () => {
  const space = {
    id: "sp-node-aec",
    folder: "/Users/pablowerlang",
    tabs: [{ id: "tb-chat" }, { id: "tb-term" }],
  };
  const panes = [
    { pane: "p1", tab: "tb-other", cwd: "/Users/pablowerlang/other" },
    { pane: "p2", tab: "tb-chat", cwd: null },
    { pane: "p3", tab: "tb-term", cwd: "/Users/pablowerlang/workspaces/node-aec/sub" },
  ];

  // Pinned space uses its locked pinned_locations entry over space.folder and pane cwd.
  assert.equal(
    resolveSpaceFolder(space, {
      panes,
      pinnedSpaces: ["sp-node-aec"],
      pinnedLocations: { "sp-node-aec": "/Users/pablowerlang/workspaces/node-aec" },
    }),
    "/Users/pablowerlang/workspaces/node-aec"
  );

  // Unpinned space ignores stale pinned_locations and uses the first live pane cwd in its tabs.
  assert.equal(
    resolveSpaceFolder(space, {
      panes,
      pinnedSpaces: [],
      pinnedLocations: { "sp-node-aec": "/Users/pablowerlang/workspaces/stale" },
    }),
    "/Users/pablowerlang/workspaces/node-aec/sub"
  );

  // Without live terminal panes in the space, fall back to space.folder.
  assert.equal(
    resolveSpaceFolder(space, {
      panes: [{ pane: "p1", tab: "tb-other", cwd: "/Users/pablowerlang/other" }],
      pinnedSpaces: [],
      pinnedLocations: {},
    }),
    "/Users/pablowerlang"
  );

  assert.equal(resolveSpaceFolder(null), "");
});
