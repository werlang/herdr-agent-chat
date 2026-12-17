import { test } from "node:test";
import assert from "node:assert/strict";

import {
  appendGeneration,
  composeConversationBlocks,
  createConversation,
  deleteConversation,
  findConversationByTerminal,
  loadConversation,
  ownedTerminals,
  promoteTerminalConversation,
  saveConversation,
  CONVERSATIONS_STORAGE_KEY,
  MAX_CONVERSATIONS,
} from "../mods/agent-chat/conversation-store.js";

/** Simple object-backed storage that records every key written. */
function memoryStorage(initial = {}) {
  const data = { ...initial };
  const sets = [];
  return {
    data,
    sets,
    get: (key) => data[key],
    set: (key, value) => {
      sets.push(key);
      data[key] = value;
    },
  };
}

/** Async storage variant to prove both sync and async backends work. */
function asyncStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key) => data[key],
    set: async (key, value) => {
      data[key] = value;
    },
  };
}

test("createConversation builds an empty harness-agnostic conversation", () => {
  const conv = createConversation({ id: "conv-1" });
  assert.equal(conv.version, 1);
  assert.equal(conv.id, "conv-1");
  assert.equal(conv.machine, null);
  assert.equal(conv.cwd, "");
  assert.deepEqual(conv.generations, []);
  assert.equal(conv.activeIndex, -1);
  assert.ok(!Number.isNaN(Date.parse(conv.createdAt)));
  assert.ok(!Number.isNaN(Date.parse(conv.updatedAt)));
});

test("createConversation accepts machine and cwd", () => {
  const conv = createConversation({ id: "conv-2", machine: "rpi5", cwd: "/src/app" });
  assert.equal(conv.machine, "rpi5");
  assert.equal(conv.cwd, "/src/app");
});

test("promoteTerminalConversation seeds generation 0 from an external terminal", () => {
  const conv = promoteTerminalConversation({
    id: "conv-3",
    terminal: "t9",
    harness: "claude",
    modelId: "claude-opus-5",
    modelLabel: "Opus 5",
    providerID: "anthropic",
    effort: "high",
    machine: "rpi5",
    cwd: "/src/app",
  });
  assert.equal(conv.machine, "rpi5");
  assert.equal(conv.cwd, "/src/app");
  assert.equal(conv.activeIndex, 0);
  assert.equal(conv.generations.length, 1);
  const gen = conv.generations[0];
  assert.equal(gen.harness, "claude-code");
  assert.equal(gen.modelId, "claude-opus-5");
  assert.equal(gen.modelLabel, "Opus 5");
  assert.equal(gen.providerID, "anthropic");
  assert.equal(gen.effort, "high");
  assert.equal(gen.terminal, "t9");
  assert.equal(gen.owned, false);
  assert.equal(gen.sessionRef, null);
  assert.deepEqual(gen.frozenBlocks, []);
  assert.equal(gen.seam, null);
  assert.ok(gen.id);
  assert.ok(!Number.isNaN(Date.parse(gen.startedAt)));
});

test("promoteTerminalConversation honors an explicit owned: true", () => {
  const conv = promoteTerminalConversation({ id: "c", terminal: "t1", harness: "codex", owned: true });
  assert.equal(conv.generations[0].owned, true);
});

test("appendGeneration freezes the previous snapshot, appends a seam and leaves input untouched", () => {
  const base = promoteTerminalConversation({
    id: "conv-4",
    terminal: "t9",
    harness: "claude-code",
    modelId: "claude-opus-5",
    modelLabel: "Opus 5",
    effort: "high",
    machine: null,
    cwd: "/src/app",
  });
  const frozen = [
    { type: "user", text: "First prompt" },
    { type: "assistant", text: "First reply" },
  ];
  const seam = {
    handoffPath: "/tmp/herdr-handoff.abc/handoff.md",
    digestPreview: "First prompt …",
    at: "2026-01-02T03:04:05.000Z",
  };
  const next = appendGeneration(base, {
    harness: "codex",
    modelId: "gpt-5-codex",
    modelLabel: "GPT-5 Codex",
    effort: "medium",
    terminal: "t10",
    frozenBlocksOfPrev: frozen,
    seam,
  });

  // The original conversation is untouched.
  assert.deepEqual(base.generations[0].frozenBlocks, []);
  assert.equal(base.activeIndex, 0);
  assert.equal(base.generations.length, 1);

  // Previous generation froze the snapshot; new generation is active.
  assert.deepEqual(next.generations[0].frozenBlocks, frozen);
  assert.notEqual(next.generations[0].frozenBlocks, frozen);
  assert.equal(next.generations.length, 2);
  assert.equal(next.activeIndex, 1);
  assert.ok(Date.parse(next.updatedAt) >= Date.parse(base.updatedAt));

  const gen = next.generations[1];
  assert.equal(gen.harness, "codex");
  assert.equal(gen.modelId, "gpt-5-codex");
  assert.equal(gen.modelLabel, "GPT-5 Codex");
  assert.equal(gen.effort, "medium");
  assert.equal(gen.terminal, "t10");
  assert.equal(gen.owned, true);
  assert.equal(gen.sessionRef, null);
  assert.deepEqual(gen.frozenBlocks, []);
  assert.equal(gen.seam.id.startsWith("seam-"), true);
  assert.equal(gen.seam.fromHarness, "claude-code");
  assert.equal(gen.seam.fromModel, "Opus 5");
  assert.equal(gen.seam.toHarness, "codex");
  assert.equal(gen.seam.toModel, "GPT-5 Codex");
  assert.equal(gen.seam.fromTerminal, "t9");
  assert.equal(gen.seam.handoffPath, "/tmp/herdr-handoff.abc/handoff.md");
  assert.equal(gen.seam.digestPreview, "First prompt …");
  assert.equal(gen.seam.at, "2026-01-02T03:04:05.000Z");
});

test("appendGeneration bounds and sanitizes huge frozen snapshots", () => {
  const base = promoteTerminalConversation({ id: "conv-5", terminal: "t9", harness: "claude-code" });
  const hugeBlocks = Array.from({ length: 600 }, (_, i) => ({
    type: "assistant",
    text: `${i} ${"z".repeat(30000)}`,
    nested: { list: Array.from({ length: 300 }, (_, j) => `item-${j}`) },
  }));
  hugeBlocks[0].self = hugeBlocks[0];
  const next = appendGeneration(base, {
    harness: "codex",
    terminal: "t10",
    frozenBlocksOfPrev: hugeBlocks,
  });
  const saved = next.generations[0].frozenBlocks;
  assert.ok(saved.length <= 400);
  assert.ok(JSON.stringify(saved).length <= 130000);
  for (const block of saved) {
    assert.ok(block.text.length <= 20000);
    assert.ok(block.nested.list.length <= 200);
    assert.equal(block.self, undefined);
  }
  // The last (newest) source block survives the cap.
  assert.ok(saved.some((block) => block.text.startsWith("599 ")));
  // Source blocks were not mutated.
  assert.equal(hugeBlocks[0].self, hugeBlocks[0]);
  assert.ok(hugeBlocks[0].text.length > 20000);
});

test("appendGeneration works from an empty agnostic conversation", () => {
  const base = createConversation({ id: "conv-6" });
  const next = appendGeneration(base, {
    harness: "OpenCode",
    modelLabel: "Sonnet",
    terminal: "t1",
  });
  assert.equal(next.activeIndex, 0);
  assert.equal(next.generations.length, 1);
  assert.equal(next.generations[0].harness, "opencode");
  assert.equal(next.generations[0].owned, true);
  assert.equal(next.generations[0].seam, null);
  assert.equal(base.activeIndex, -1);
});

test("ownedTerminals returns unique owned addresses only, excluding external terminals", () => {
  let conv = promoteTerminalConversation({
    id: "conv-7",
    terminal: "t9",
    harness: "claude-code",
    owned: false,
  });
  conv = appendGeneration(conv, { harness: "codex", terminal: "t10", frozenBlocksOfPrev: [] });
  conv = appendGeneration(conv, { harness: "opencode", terminal: "rpi5/t20", frozenBlocksOfPrev: [] });
  conv = appendGeneration(conv, { harness: "copilot", terminal: "t10", frozenBlocksOfPrev: [] });
  conv = appendGeneration(conv, { harness: "codex", terminal: null, frozenBlocksOfPrev: [] });
  conv.generations.push({ ...conv.generations[1], id: "dup", owned: true, terminal: "t10" });
  assert.deepEqual(ownedTerminals(conv), ["t10", "rpi5/t20"]);
  assert.deepEqual(ownedTerminals({ generations: [] }), []);
  assert.deepEqual(ownedTerminals(null), []);
});

function threeGenerations() {
  let conv = promoteTerminalConversation({
    id: "conv-8",
    terminal: "t9",
    harness: "claude-code",
    modelLabel: "Opus 5",
    owned: false,
  });
  conv = appendGeneration(conv, {
    harness: "codex",
    modelLabel: "GPT-5",
    terminal: "t10",
    frozenBlocksOfPrev: [
      { type: "user", text: "Gen0 prompt" },
      { type: "assistant", text: "Gen0 reply" },
    ],
    seam: {
      id: "seam-1",
      handoffPath: "/tmp/herdr-handoff.one/handoff.md",
      digestPreview: "Gen0 preview",
      at: "2026-01-01T00:00:00.000Z",
    },
  });
  conv = appendGeneration(conv, {
    harness: "opencode",
    modelLabel: "Sonnet 5",
    terminal: "t11",
    frozenBlocksOfPrev: [
      { type: "user", text: "Gen1 prompt" },
      { type: "assistant", text: "Gen1 reply" },
    ],
    seam: {
      id: "seam-2",
      handoffPath: "/tmp/herdr-handoff.two/handoff.md",
      digestPreview: "Gen1 preview",
      at: "2026-01-02T00:00:00.000Z",
    },
  });
  return conv;
}

test("composeConversationBlocks stitches frozen generations, seams and live blocks in order", () => {
  const conv = threeGenerations();
  const live = [
    { type: "user", text: "Gen2 live prompt" },
    { type: "assistant", text: "Gen2 live reply" },
  ];
  const frozenBefore = JSON.stringify(conv.generations.map((g) => g.frozenBlocks));
  const composed = composeConversationBlocks(conv, live);

  assert.deepEqual(
    composed.map((block) => [block.type, block.generationIndex, block.text || block.id]),
    [
      ["user", 0, "Gen0 prompt"],
      ["assistant", 0, "Gen0 reply"],
      ["seam", 1, "seam-1"],
      ["user", 1, "Gen1 prompt"],
      ["assistant", 1, "Gen1 reply"],
      ["seam", 2, "seam-2"],
      ["user", 2, "Gen2 live prompt"],
      ["assistant", 2, "Gen2 live reply"],
    ]
  );

  const seam1 = composed[2];
  assert.deepEqual(seam1, {
    type: "seam",
    id: "seam-1",
    fromHarness: "claude-code",
    fromModel: "Opus 5",
    toHarness: "codex",
    toModel: "GPT-5",
    fromTerminal: "t9",
    handoffPath: "/tmp/herdr-handoff.one/handoff.md",
    digestPreview: "Gen0 preview",
    at: "2026-01-01T00:00:00.000Z",
    generationIndex: 1,
  });
  assert.equal(composed[5].fromHarness, "codex");
  assert.equal(composed[5].toHarness, "opencode");
  assert.equal(composed[5].fromTerminal, "t10");

  // Inputs were never mutated and output blocks are fresh clones.
  assert.equal(JSON.stringify(conv.generations.map((g) => g.frozenBlocks)), frozenBefore);
  assert.deepEqual(live, [
    { type: "user", text: "Gen2 live prompt" },
    { type: "assistant", text: "Gen2 live reply" },
  ]);
  composed[0].text = "mutated";
  composed[2].handoffPath = "mutated";
  assert.equal(conv.generations[0].frozenBlocks[0].text, "Gen0 prompt");
  assert.equal(conv.generations[1].seam.handoffPath, "/tmp/herdr-handoff.one/handoff.md");
});

test("composeConversationBlocks handles 2 generations, activeIndex 0 and fallback seams", () => {
  let conv = promoteTerminalConversation({
    id: "conv-9",
    terminal: "t1",
    harness: "claude-code",
    modelId: "claude-opus-5",
  });
  conv = appendGeneration(conv, {
    harness: "codex",
    modelId: "gpt-5",
    terminal: "t2",
    frozenBlocksOfPrev: [{ type: "user", text: "only gen0" }],
    seam: { handoffPath: "/tmp/h/handoff.md", digestPreview: "prev" },
  });
  // No seam filled from/to in appendGeneration? derived from generations:
  const two = composeConversationBlocks(conv, [{ type: "assistant", text: "live" }]);
  assert.deepEqual(
    two.map((b) => [b.type, b.generationIndex]),
    [
      ["user", 0],
      ["seam", 1],
      ["assistant", 1],
    ]
  );
  assert.equal(two[1].fromHarness, "claude-code");
  assert.equal(two[1].fromModel, "claude-opus-5");
  assert.equal(two[1].toHarness, "codex");
  assert.equal(two[1].toModel, "gpt-5");
  assert.equal(two[1].fromTerminal, "t1");
  assert.ok(two[1].at);

  // activeIndex 0 uses only live blocks for generation 0.
  const first = composeConversationBlocks(
    { ...conv, activeIndex: 0 },
    [{ type: "user", text: "live 0" }]
  );
  assert.deepEqual(first, [{ type: "user", text: "live 0", generationIndex: 0 }]);
});

test("composeConversationBlocks derives a seam when none is stored", () => {
  let conv = promoteTerminalConversation({
    id: "conv-10",
    terminal: "t1",
    harness: "opencode",
    modelLabel: "Sonnet",
  });
  conv = appendGeneration(conv, {
    harness: "codex",
    modelLabel: "GPT-5",
    terminal: "t2",
    frozenBlocksOfPrev: [{ type: "user", text: "hi" }],
  });
  const blocks = composeConversationBlocks(conv, [{ type: "assistant", text: "yo" }]);
  assert.equal(blocks[1].type, "seam");
  assert.equal(blocks[1].fromHarness, "opencode");
  assert.equal(blocks[1].toHarness, "codex");
  assert.equal(blocks[1].fromModel, "Sonnet");
  assert.equal(blocks[1].toModel, "GPT-5");
  assert.equal(blocks[1].fromTerminal, "t1");
  assert.equal(blocks[1].handoffPath, "");
  assert.equal(blocks[1].digestPreview, "");
  assert.equal(blocks[1].id.startsWith("seam-"), true);
});

test("persistence round-trips conversations and finds them by terminal", async () => {
  const storage = memoryStorage();
  const conv = threeGenerations();
  const saved = await saveConversation(storage, conv);
  assert.deepEqual(saved, conv);
  assert.deepEqual(Object.keys(storage.data), [CONVERSATIONS_STORAGE_KEY]);
  assert.equal(storage.sets.every((key) => key === CONVERSATIONS_STORAGE_KEY), true);

  const loaded = await loadConversation(storage, "conv-8");
  assert.deepEqual(loaded, conv);
  assert.notEqual(loaded, conv);

  const byOld = await findConversationByTerminal(storage, "t9");
  assert.equal(byOld.id, "conv-8");
  const byCurrent = await findConversationByTerminal(storage, "t11");
  assert.equal(byCurrent.id, "conv-8");
  assert.equal(await findConversationByTerminal(storage, "missing"), null);
  assert.equal(await loadConversation(storage, "missing"), null);
});

test("async storage and JSON-string storage values work", async () => {
  const storage = asyncStorage();
  const conv = promoteTerminalConversation({ id: "conv-11", terminal: "t4", harness: "copilot" });
  await saveConversation(storage, conv);
  assert.deepEqual(await loadConversation(storage, "conv-11"), conv);

  const raw = { ...storage.data, [CONVERSATIONS_STORAGE_KEY]: JSON.stringify(storage.data[CONVERSATIONS_STORAGE_KEY]) };
  const stringStorage = memoryStorage(raw);
  assert.deepEqual(await loadConversation(stringStorage, "conv-11"), conv);
  assert.equal((await findConversationByTerminal(stringStorage, "t4")).id, "conv-11");
});

test("deleteConversation removes one conversation and reports whether it existed", async () => {
  const storage = memoryStorage();
  await saveConversation(storage, createConversation({ id: "a" }));
  await saveConversation(storage, createConversation({ id: "b" }));
  assert.equal(await deleteConversation(storage, "a"), true);
  assert.equal(await loadConversation(storage, "a"), null);
  assert.ok(await loadConversation(storage, "b"));
  assert.equal(await deleteConversation(storage, "a"), false);
});

test("saving an existing id replaces it and moves it to most recent", async () => {
  const storage = memoryStorage();
  const first = createConversation({ id: "a", cwd: "/old" });
  await saveConversation(storage, first);
  await saveConversation(storage, createConversation({ id: "b" }));
  const updated = { ...first, cwd: "/new" };
  await saveConversation(storage, updated);
  assert.equal(storage.data[CONVERSATIONS_STORAGE_KEY].conversations.length, 2);
  assert.equal((await loadConversation(storage, "a")).cwd, "/new");
  const list = storage.data[CONVERSATIONS_STORAGE_KEY].conversations;
  assert.deepEqual(list.map((c) => c.id), ["b", "a"]);
});

test("storage corrupt/missing data is handled gracefully and overwritten on save", async () => {
  const corrupt = memoryStorage({ [CONVERSATIONS_STORAGE_KEY]: "{not json" });
  assert.equal(await loadConversation(corrupt, "a"), null);
  assert.equal(await findConversationByTerminal(corrupt, "t1"), null);
  assert.equal(await deleteConversation(corrupt, "a"), false);

  const wrongShape = memoryStorage({ [CONVERSATIONS_STORAGE_KEY]: { conversations: [{ id: "x" }, null, 42] } });
  assert.equal(await loadConversation(wrongShape, "x"), null);

  const missing = memoryStorage();
  assert.equal(await loadConversation(missing, "a"), null);
  assert.equal(await findConversationByTerminal(missing, "t1"), null);
  const saved = await saveConversation(missing, createConversation({ id: "a" }));
  assert.equal(saved.id, "a");
  assert.equal((await loadConversation(missing, "a")).id, "a");
  // A storage object with no backing methods still degrades without throwing on reads.
  assert.equal(await loadConversation({}, "a"), null);
  assert.equal(await findConversationByTerminal({}, "t1"), null);

  const throwing = {
    get: () => {
      throw new Error("boom");
    },
    set: () => {
      throw new Error("boom");
    },
  };
  assert.equal(await loadConversation(throwing, "a"), null);
  assert.equal(await findConversationByTerminal(throwing, "t1"), null);
});

test("persisted conversations are capped at the 30 most recently saved", async () => {
  const storage = memoryStorage();
  for (let i = 0; i < MAX_CONVERSATIONS + 5; i++) {
    await saveConversation(storage, createConversation({ id: `conv-${i}` }));
  }
  const stored = storage.data[CONVERSATIONS_STORAGE_KEY].conversations;
  assert.equal(stored.length, MAX_CONVERSATIONS);
  assert.equal(stored[0].id, "conv-5");
  assert.equal(stored.at(-1).id, `conv-${MAX_CONVERSATIONS + 4}`);
  for (let i = 0; i < 5; i++) {
    assert.equal(await loadConversation(storage, `conv-${i}`), null);
  }
  assert.ok(await loadConversation(storage, "conv-5"));
  assert.ok(await loadConversation(storage, `conv-${MAX_CONVERSATIONS + 4}`));
});

test("saveConversation rejects a conversation without an id", async () => {
  const storage = memoryStorage();
  await assert.rejects(() => saveConversation(storage, { generations: [] }), /requires a conversation with an id/);
  await assert.rejects(() => saveConversation(storage, null), /requires a conversation with an id/);
});
