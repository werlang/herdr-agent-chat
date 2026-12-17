import assert from "node:assert/strict";
import test from "node:test";
import {
  RECENT_SELECTION_LIMIT,
  catalogCacheKey,
  discoverHarnessModels,
  groupCatalogForPicker,
  readCatalogCache,
  readLastSelection,
  readRecentSelections,
  recentCatalogEntries,
  refreshCatalog,
  rememberRecentSelection,
  resolveInitialSelection,
  writeLastSelection,
} from "../mods/agent-chat/unified-catalog.js";

const CLAUDE_STDOUT = JSON.stringify({
  type: "control_response",
  response: {
    response: {
      models: [
        {
          value: "opus",
          displayName: "Opus 5.5",
          description: "Most capable",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
        {
          value: "sonnet",
          displayName: "Sonnet 5.5",
          description: "Fast",
          supportsEffort: true,
          supportedEffortLevels: ["medium", "high"],
        },
      ],
    },
  },
});

const CODEX_STDOUT = [
  JSON.stringify({ id: 1, result: { userAgent: "herdr/0.172.0" } }),
  JSON.stringify({
    id: 2,
    result: {
      data: [
        {
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "ultra" }],
        },
        { model: "hidden-model", hidden: true },
      ],
    },
  }),
].join("\n");

const COPILOT_STDOUT = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
  JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: {
      sessionId: "abc",
      models: {
        availableModels: [
          { modelId: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", description: "Versatile" },
          { modelId: "gpt-6-luna", name: "GPT-6 Luna", description: "Light" },
        ],
      },
      configOptions: [
        { id: "model", currentValue: "claude-sonnet-5.5" },
        {
          id: "reasoning_effort",
          currentValue: "xhigh",
          options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
        },
      ],
    },
  }),
].join("\n");

const AGY_STDOUT = [
  "gemini-4-neon-low\tGemini 4 Neon",
  "gemini-4-neon-high\tGemini 4 Neon",
  "claude-opus-5-5-medium\tClaude Opus 5.5",
].join("\n");

const OPENCODE_MODELS_STDOUT = JSON.stringify({
  data: [
    {
      id: "m1",
      modelID: "deepseek-v4.1-flash",
      providerID: "opencode-go",
      name: "DeepSeek V4.1 Flash",
      type: "chat",
      variants: [{ id: "low" }, { id: "max" }],
    },
    { id: "m2", modelID: "muse-ember", providerID: "opencode", name: "Muse Ember", variants: [] },
    { id: "m3", modelID: "embed", providerID: "opencode", name: "Embed", type: "embedding" },
  ],
});

const OPENCODE_PROVIDERS_STDOUT = JSON.stringify({
  data: [
    { id: "opencode-go", name: "OpenCode Go" },
    { id: "opencode", name: "OpenCode" },
  ],
});

const BINS = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  copilot: "copilot",
  antigravity: "agy",
};

function detectionStdout(installed) {
  return installed.map((id) => `${BINS[id] || id}\t/usr/local/bin/${BINS[id] || id}`).join("\n");
}

function classifyCall(command, args) {
  if (command === "sh" && args[0] === "-lc") {
    const script = String(args[1] || "");
    if (script.includes("for b in claude codex opencode copilot agy")) return "detection";
    if (script.includes("claude -p")) return "claude";
    if (script.includes("codex app-server")) return "codex";
    if (script.includes("copilot --acp")) return "copilot";
    if (script.includes("agy models")) return "antigravity";
    return "shell";
  }
  if (command === "opencode" && args[0] === "api") {
    if (args[2] === "/api/model") return "opencodeModels";
    if (args[2] === "/api/provider") return "opencodeProviders";
    return "opencodeApi";
  }
  return "unknown";
}

function createExec({ installed = [], results = {} } = {}) {
  const calls = [];
  const exec = async (command, args, options = {}) => {
    const call = { command, args, options };
    calls.push(call);
    const route = classifyCall(command, args);
    let value =
      route === "detection"
        ? results.detection !== undefined
          ? results.detection
          : { code: 0, stdout: detectionStdout(installed) }
        : results[route];
    if (typeof value === "function") value = value(call);
    if (value instanceof Error) throw value;
    if (value === undefined) return { code: 1, stdout: "", stderr: `${route} not configured` };
    return value;
  };
  return { exec, calls };
}

function memoryStorage() {
  const map = new Map();
  return {
    map,
    get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    set(key, value) {
      map.set(key, value);
    },
  };
}

const ALL_RESULTS = {
  claude: { code: 0, stdout: CLAUDE_STDOUT },
  codex: { code: 0, stdout: CODEX_STDOUT },
  copilot: { code: 0, stdout: COPILOT_STDOUT },
  antigravity: { code: 0, stdout: AGY_STDOUT },
  opencodeModels: { code: 0, stdout: OPENCODE_MODELS_STDOUT },
  opencodeProviders: { code: 0, stdout: OPENCODE_PROVIDERS_STDOUT },
};

function fullCatalogExec(overrides = {}, installed = Object.keys(BINS)) {
  return createExec({ installed, results: { ...ALL_RESULTS, ...overrides } });
}

async function fullCatalog(overrides = {}, installed = Object.keys(BINS)) {
  const storage = memoryStorage();
  const { exec } = fullCatalogExec(overrides, installed);
  return refreshCatalog({ storage, exec });
}

test("discoverHarnessModels reuses each parser and normalizes entries", async () => {
  const { exec, calls } = createExec({ results: ALL_RESULTS });
  const on = "rpi5";
  const claude = await discoverHarnessModels("claude", { exec, on });
  assert.equal(claude.ok, true);
  assert.equal(claude.models.length, 2);
  assert.equal(claude.models[0].key, "claude-code::opus");
  assert.equal(claude.models[0].harness, "claude-code");
  assert.equal(claude.models[0].harnessLabel, "Claude Code");
  assert.equal(claude.models[0].id, "opus");
  assert.equal(claude.models[0].label, "Opus 5.5");
  assert.equal(claude.models[0].providerID, null);
  assert.equal(claude.models[0].providerName, null);
  assert.deepEqual(claude.models[0].efforts, ["low", "medium", "high"]);
  assert.equal(claude.models[0].defaultEffort, null);
  assert.equal(claude.models[0].raw.id, "opus");

  const codex = await discoverHarnessModels("codex", { exec, on });
  assert.equal(codex.ok, true);
  assert.equal(codex.models.length, 1);
  assert.equal(codex.models[0].key, "codex::gpt-6.2-sol");
  assert.equal(codex.models[0].label, "GPT-6.2-Sol");
  assert.deepEqual(codex.models[0].efforts, ["medium", "ultra"]);
  assert.equal(codex.models[0].defaultEffort, "medium");
  assert.equal(codex.models[0].raw.slug, "gpt-6.2-sol");

  const copilot = await discoverHarnessModels("copilot", { exec, on });
  assert.equal(copilot.ok, true);
  assert.equal(copilot.models.length, 2);
  assert.equal(copilot.models[0].key, "copilot::claude-sonnet-5.5");
  assert.equal(copilot.models[0].label, "Claude Sonnet 5.5");
  assert.deepEqual(copilot.models[0].efforts, ["low", "high", "xhigh"]);
  assert.equal(copilot.models[0].defaultEffort, "xhigh");
  assert.equal(copilot.models[1].id, "gpt-6-luna");
  assert.deepEqual(copilot.models[1].efforts, []);
  assert.equal(copilot.models[1].defaultEffort, null);

  const antigravity = await discoverHarnessModels("antigravity", { exec, on });
  assert.equal(antigravity.ok, true);
  assert.equal(antigravity.models.length, 2);
  assert.equal(antigravity.models[0].key, "antigravity::gemini-4-neon");
  assert.equal(antigravity.models[0].label, "Gemini 4 Neon");
  assert.deepEqual(antigravity.models[0].efforts, ["low", "high"]);
  assert.deepEqual(antigravity.models[0].raw.variants, {
    low: "gemini-4-neon-low",
    high: "gemini-4-neon-high",
  });
  assert.equal(antigravity.models[1].id, "claude-opus-5-5");
  assert.deepEqual(antigravity.models[1].efforts, ["medium"]);

  const opencode = await discoverHarnessModels("opencode", { exec, on });
  assert.equal(opencode.ok, true);
  assert.equal(opencode.models.length, 2);
  assert.equal(opencode.models[0].key, "opencode:opencode-go:deepseek-v4.1-flash");
  assert.equal(opencode.models[0].label, "DeepSeek V4.1 Flash");
  assert.equal(opencode.models[0].providerID, "opencode-go");
  assert.equal(opencode.models[0].providerName, "OpenCode Go");
  assert.deepEqual(opencode.models[0].efforts, ["default", "low", "max"]);
  assert.equal(opencode.models[0].defaultEffort, "default");
  assert.equal(opencode.models[1].key, "opencode:opencode:muse-ember");
  assert.equal(opencode.models[1].providerName, "OpenCode");
  assert.deepEqual(opencode.models[1].efforts, []);
  assert.equal(opencode.models[1].defaultEffort, null);

  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.options.on === on));
  const claudeCall = calls.find((call) => classifyCall(call.command, call.args) === "claude");
  assert.match(claudeCall.args[1], /claude -p --input-format stream-json/);
  const codexCall = calls.find((call) => classifyCall(call.command, call.args) === "codex");
  assert.equal(codexCall.options.timeout, 10_000);
  const copilotCall = calls.find((call) => classifyCall(call.command, call.args) === "copilot");
  assert.equal(copilotCall.options.timeout, 15_000);
  const agyCall = calls.find((call) => classifyCall(call.command, call.args) === "antigravity");
  assert.equal(agyCall.args[1], "agy models 2>/dev/null");
});

test("discoverHarnessModels fails gracefully per harness", async () => {
  const { exec } = createExec({
    results: {
      claude: new Error("timed out"),
      codex: { code: 1, stdout: "", stderr: "auth required" },
      copilot: { code: 0, stdout: "malformed\n" },
      antigravity: { code: 0, stdout: "" },
      opencodeModels: { code: 0, stdout: "{not json" },
      opencodeProviders: { code: 0, stdout: "{}" },
    },
  });
  for (const [harness, pattern] of [
    ["claude-code", /timed out/],
    ["codex", /auth required/],
    ["copilot", /no models/],
    ["antigravity", /no models/],
    ["opencode", /JSON|Unexpected|property name/],
  ]) {
    const result = await discoverHarnessModels(harness, { exec });
    assert.equal(result.ok, false, harness);
    assert.deepEqual(result.models, []);
    assert.match(result.error, pattern);
  }
  const unknown = await discoverHarnessModels("aider", { exec });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown harness/);
});

test("opencode keeps model discovery when provider listing fails", async () => {
  const { exec } = createExec({
    results: {
      opencodeModels: { code: 0, stdout: OPENCODE_MODELS_STDOUT },
      opencodeProviders: new Error("provider endpoint down"),
    },
  });
  const result = await discoverHarnessModels("opencode", { exec });
  assert.equal(result.ok, true);
  assert.equal(result.models[0].providerName, "opencode-go");
});

test("readCatalogCache returns cached entries immediately and keys caches by machine", async () => {
  const storage = memoryStorage();
  assert.deepEqual(await readCatalogCache(storage, "local"), {
    updatedAt: null,
    installed: [],
    byHarness: {},
    entries: [],
  });
  const { exec } = createExec({
    installed: ["claude-code"],
    results: { claude: { code: 0, stdout: CLAUDE_STDOUT } },
  });
  const fresh = await refreshCatalog({ storage, exec });
  assert.equal(typeof fresh.updatedAt, "number");
  assert.deepEqual(fresh.installed, ["claude-code"]);
  assert.equal(fresh.entries.length, 2);
  const cached = await readCatalogCache(storage, "local");
  assert.deepEqual(cached, fresh);
  assert.deepEqual(cached.byHarness["claude-code"], fresh.entries);
  assert.deepEqual(await readCatalogCache(storage, "rpi5"), {
    updatedAt: null,
    installed: [],
    byHarness: {},
    entries: [],
  });
  assert.match(catalogCacheKey("local"), /local$/);
  assert.match(catalogCacheKey("rpi5"), /rpi5$/);
});

test("refreshCatalog uses `on` as machine key and passes it to detection and discovery", async () => {
  const storage = memoryStorage();
  const { exec, calls } = createExec({
    installed: ["claude-code"],
    results: { claude: { code: 0, stdout: CLAUDE_STDOUT } },
  });
  const remote = await refreshCatalog({ storage, exec, on: "rpi5" });
  assert.deepEqual(remote.installed, ["claude-code"]);
  assert.ok(calls.length > 1);
  assert.ok(calls.every((call) => call.options.on === "rpi5"));
  assert.deepEqual((await readCatalogCache(storage, "local")).installed, []);
  assert.deepEqual((await readCatalogCache(storage, "rpi5")).entries, remote.entries);
});

test("unified catalog never deduplicates same-named models across harnesses or providers", async () => {
  const storage = memoryStorage();
  const sharedClaude = JSON.stringify({
    type: "control_response",
    response: {
      response: { models: [{ value: "shared", displayName: "Shared Claude" }] },
    },
  });
  const sharedCodex = [
    JSON.stringify({ id: 1 }),
    JSON.stringify({
      id: 2,
      result: { data: [{ model: "shared", displayName: "Shared Codex" }] },
    }),
  ].join("\n");
  const duplicateModels = JSON.stringify({
    data: [
      { modelID: "dup", providerID: "p1", name: "Dup One", variants: [] },
      { modelID: "dup", providerID: "p2", name: "Dup Two", variants: [] },
    ],
  });
  const { exec } = createExec({
    installed: ["claude-code", "codex", "opencode"],
    results: {
      claude: { code: 0, stdout: sharedClaude },
      codex: { code: 0, stdout: sharedCodex },
      opencodeModels: { code: 0, stdout: duplicateModels },
      opencodeProviders: { code: 0, stdout: JSON.stringify({ data: [] }) },
    },
  });
  const catalog = await refreshCatalog({ storage, exec });
  assert.equal(catalog.entries.length, 4);
  assert.equal(new Set(catalog.entries.map((entry) => entry.key)).size, 4);
  assert.deepEqual(
    catalog.entries.map((entry) => entry.key),
    ["claude-code::shared", "codex::shared", "opencode:p1:dup", "opencode:p2:dup"]
  );
  assert.deepEqual(
    catalog.entries.map((entry) => entry.harness),
    ["claude-code", "codex", "opencode", "opencode"]
  );
  assert.deepEqual(
    catalog.entries.map((entry) => entry.label),
    ["Shared Claude", "Shared Codex", "Dup One", "Dup Two"]
  );
});

test("refreshCatalog preserves failed harness caches and drops uninstalled harnesses", async () => {
  const storage = memoryStorage();
  const first = fullCatalogExec({}, ["claude-code", "codex", "antigravity"]);
  const initial = await refreshCatalog({ storage, exec: first.exec });
  assert.deepEqual(initial.installed, ["claude-code", "codex", "antigravity"]);
  const previousClaude = initial.byHarness["claude-code"];
  const previousCodex = initial.byHarness.codex;
  assert.equal(previousClaude.length, 2);
  assert.equal(previousCodex.length, 1);

  // Second refresh: codex uninstalled, claude fails, antigravity has fresh data.
  const second = createExec({
    installed: ["claude-code", "antigravity"],
    results: {
      claude: { code: 1, stdout: "", stderr: "claude session failed" },
      antigravity: { code: 0, stdout: "gemini-4-neon-low\tGemini 4 Neon\n" },
    },
  });
  const merged = await refreshCatalog({ storage, exec: second.exec });
  assert.deepEqual(merged.installed, ["claude-code", "antigravity"]);
  assert.deepEqual(merged.byHarness["claude-code"], previousClaude);
  assert.equal("codex" in merged.byHarness, false);
  assert.equal(merged.entries.some((entry) => entry.harness === "codex"), false);
  assert.equal(merged.byHarness.antigravity.length, 1);
  assert.equal(merged.byHarness.antigravity[0].id, "gemini-4-neon");
  assert.equal(merged.entries.length, 3);
  assert.ok(merged.updatedAt >= initial.updatedAt);
  assert.deepEqual(await readCatalogCache(storage, "local"), merged);
});

test("refreshCatalog keeps successful harnesses when another fails on first discovery", async () => {
  const storage = memoryStorage();
  const { exec } = createExec({
    installed: ["claude-code", "codex", "copilot"],
    results: {
      claude: { code: 0, stdout: CLAUDE_STDOUT },
      codex: new Error("codex app-server timed out"),
      copilot: { code: 0, stdout: COPILOT_STDOUT },
    },
  });
  const catalog = await refreshCatalog({ storage, exec });
  assert.deepEqual(catalog.installed, ["claude-code", "codex", "copilot"]);
  assert.equal(catalog.byHarness["claude-code"].length, 2);
  assert.deepEqual(catalog.byHarness.codex, []);
  assert.equal(catalog.byHarness.copilot.length, 2);
  assert.equal(catalog.entries.some((entry) => entry.harness === "codex"), false);
});

test("refreshCatalog leaves the cached catalog untouched when detection fails", async () => {
  const storage = memoryStorage();
  const first = createExec({
    installed: ["claude-code"],
    results: { claude: { code: 0, stdout: CLAUDE_STDOUT } },
  });
  const seeded = await refreshCatalog({ storage, exec: first.exec });
  const failing = createExec({
    results: { detection: { code: 1, stdout: "", stderr: "ssh unreachable" } },
  });
  const result = await refreshCatalog({ storage, exec: failing.exec });
  assert.match(result.error, /ssh unreachable/);
  assert.deepEqual(result.installed, seeded.installed);
  assert.deepEqual(result.byHarness, seeded.byHarness);
  assert.deepEqual(await readCatalogCache(storage, "local"), seeded);
});

test("refreshCatalog can restrict discovery to a harness subset and keeps other cached harnesses", async () => {
  const storage = memoryStorage();
  const first = createExec({
    installed: ["claude-code", "codex"],
    results: {
      claude: { code: 0, stdout: CLAUDE_STDOUT },
      codex: { code: 0, stdout: CODEX_STDOUT },
    },
  });
  const initial = await refreshCatalog({ storage, exec: first.exec });
  const second = createExec({
    installed: ["claude-code", "codex"],
    results: { claude: { code: 0, stdout: CLAUDE_STDOUT } },
  });
  const updated = await refreshCatalog({
    storage,
    exec: second.exec,
    harnesses: ["claude-code"],
  });
  assert.deepEqual(updated.byHarness.codex, initial.byHarness.codex);
  const routes = second.calls.map((call) => classifyCall(call.command, call.args));
  assert.equal(routes.includes("codex"), false);
});

test("groupCatalogForPicker orders active harness first then canonical order", async () => {
  const catalog = await fullCatalog();
  const groups = groupCatalogForPicker(catalog.entries);
  assert.deepEqual(
    groups.map((group) => group.harness),
    ["claude-code", "codex", "opencode", "copilot", "antigravity"]
  );
  assert.ok(groups.every((group) => group.active === false));
  assert.equal(groups[0].label, "Claude Code");
  assert.equal(groups[0].icon, "claude");
  assert.equal(groups[2].entries[0].providerName, "OpenCode Go");

  const withActive = groupCatalogForPicker(catalog.entries, { activeHarness: "codex" });
  assert.deepEqual(
    withActive.map((group) => group.harness),
    ["codex", "claude-code", "opencode", "copilot", "antigravity"]
  );
  assert.deepEqual(
    withActive.map((group) => group.active),
    [true, false, false, false, false]
  );

  const aliasActive = groupCatalogForPicker(catalog.entries, { activeHarness: "claude" });
  assert.equal(aliasActive[0].harness, "claude-code");
  assert.equal(aliasActive[0].active, true);

  const missingActive = groupCatalogForPicker(
    catalog.entries.filter((entry) => entry.harness === "claude-code"),
    { activeHarness: "codex" }
  );
  assert.deepEqual(missingActive.map((group) => group.harness), ["claude-code"]);
  assert.equal(missingActive[0].active, false);
});

test("groupCatalogForPicker searches model names and harness names", async () => {
  const catalog = await fullCatalog();
  const sonnet = groupCatalogForPicker(catalog.entries, { query: "sonnet" });
  assert.deepEqual(
    sonnet.map((group) => group.harness),
    ["claude-code", "copilot"]
  );
  assert.deepEqual(
    sonnet.map((group) => group.entries.map((entry) => entry.id)),
    [["sonnet"], ["claude-sonnet-5.5"]]
  );

  const copilot = groupCatalogForPicker(catalog.entries, { query: "copilot" });
  assert.deepEqual(
    copilot.map((group) => group.harness),
    ["copilot"]
  );
  assert.equal(copilot[0].entries.length, 2);

  const harnessQuery = groupCatalogForPicker(catalog.entries, { query: "antigravity" });
  assert.deepEqual(
    harnessQuery.map((group) => group.harness),
    ["antigravity"]
  );

  const providerQuery = groupCatalogForPicker(catalog.entries, { query: "opencode go" });
  assert.deepEqual(
    providerQuery.map((group) => group.harness),
    ["opencode"]
  );
  assert.equal(providerQuery[0].entries.length, 1);
  assert.equal(providerQuery[0].entries[0].id, "deepseek-v4.1-flash");

  assert.deepEqual(groupCatalogForPicker(catalog.entries, { query: "no-such-model" }), []);
  const activeSearch = groupCatalogForPicker(catalog.entries, { activeHarness: "copilot", query: "sonnet" });
  assert.deepEqual(
    activeSearch.map((group) => group.harness),
    ["copilot", "claude-code"]
  );
});

test("last selection persists per machine and validates saved values", async () => {
  const storage = memoryStorage();
  assert.equal(await readLastSelection(storage, "local"), null);
  const saved = await writeLastSelection(storage, "local", {
    harness: "claude",
    modelId: "opus",
    providerID: null,
    effort: "high",
  });
  assert.deepEqual(saved, { harness: "claude-code", modelId: "opus", providerID: null, effort: "high" });
  assert.deepEqual(await readLastSelection(storage, "local"), saved);
  assert.equal(await readLastSelection(storage, "rpi5"), null);

  await writeLastSelection(storage, "rpi5", {
    harness: "copilot",
    modelId: "gpt-6-luna",
    providerID: null,
    effort: null,
  });
  assert.deepEqual(await readLastSelection(storage, "local"), saved);
  assert.deepEqual(await readLastSelection(storage, "rpi5"), {
    harness: "copilot",
    modelId: "gpt-6-luna",
    providerID: null,
    effort: null,
  });

  const [key] = [...storage.map.keys()];
  storage.map.set(key, { harness: "", modelId: "x" });
  assert.equal(await readLastSelection(storage, "local"), null);
  await assert.rejects(writeLastSelection(storage, "local", { harness: "codex" }), /harness and model id/);
});

test("resolveInitialSelection uses the last saved selection when still available", async () => {
  const storage = memoryStorage();
  const catalog = await fullCatalog();

  await writeLastSelection(storage, "local", {
    harness: "codex",
    modelId: "gpt-6.2-sol",
    providerID: null,
    effort: "ultra",
  });
  assert.deepEqual(await resolveInitialSelection({ storage, machineKey: "local", catalog }), {
    harness: "codex",
    modelId: "gpt-6.2-sol",
    providerID: null,
    effort: "ultra",
  });

  await writeLastSelection(storage, "local", {
    harness: "opencode",
    modelId: "deepseek-v4.1-flash",
    providerID: "opencode-go",
    effort: "max",
  });
  assert.deepEqual(await resolveInitialSelection({ storage, machineKey: "local", catalog }), {
    harness: "opencode",
    modelId: "deepseek-v4.1-flash",
    providerID: "opencode-go",
    effort: "max",
  });
  // Works when passed the plain entries array too.
  assert.deepEqual(
    await resolveInitialSelection({ storage, machineKey: "local", catalog: catalog.entries }),
    {
      harness: "opencode",
      modelId: "deepseek-v4.1-flash",
      providerID: "opencode-go",
      effort: "max",
    }
  );

  // A saved effort the model no longer supports falls back to its default.
  await writeLastSelection(storage, "local", {
    harness: "codex",
    modelId: "gpt-6.2-sol",
    providerID: null,
    effort: "low",
  });
  const adjusted = await resolveInitialSelection({ storage, machineKey: "local", catalog });
  assert.equal(adjusted.effort, "medium");
});

test("resolveInitialSelection falls back to the first available entry otherwise", async () => {
  const storage = memoryStorage();
  const catalog = await fullCatalog();
  const firstExpected = {
    harness: "claude-code",
    modelId: "opus",
    providerID: null,
    effort: "low",
  };
  assert.deepEqual(await resolveInitialSelection({ storage, machineKey: "local", catalog }), firstExpected);

  await writeLastSelection(storage, "local", {
    harness: "codex",
    modelId: "retired-model",
    providerID: null,
    effort: "high",
  });
  assert.deepEqual(await resolveInitialSelection({ storage, machineKey: "local", catalog }), firstExpected);

  // A saved model in an uninstalled harness falls back even if stale entries linger.
  await writeLastSelection(storage, "local", {
    harness: "codex",
    modelId: "gpt-6.2-sol",
    providerID: null,
    effort: "ultra",
  });
  const onlyClaudeInstalled = { ...catalog, installed: ["claude-code"] };
  assert.deepEqual(
    await resolveInitialSelection({ storage, machineKey: "local", catalog: onlyClaudeInstalled }),
    firstExpected
  );

  assert.equal(
    await resolveInitialSelection({
      storage,
      machineKey: "local",
      catalog: { updatedAt: null, installed: [], byHarness: {}, entries: [] },
    }),
    null
  );

  const opencodeOnly = {
    installed: ["opencode"],
    entries: catalog.entries.filter((entry) => entry.harness === "opencode"),
  };
  assert.deepEqual(
    await resolveInitialSelection({ storage: memoryStorage(), machineKey: "local", catalog: opencodeOnly }),
    {
      harness: "opencode",
      modelId: "deepseek-v4.1-flash",
      providerID: "opencode-go",
      effort: "default",
    }
  );
});

test("writeLastSelection records recent selections newest first, per machine", async () => {
  const storage = memoryStorage();
  assert.deepEqual(await readRecentSelections(storage, "local"), []);

  await writeLastSelection(storage, "local", {
    harness: "claude-code",
    modelId: "opus",
    effort: "high",
  });
  await writeLastSelection(storage, "rpi5", {
    harness: "codex",
    modelId: "gpt-6.2-sol",
    effort: "ultra",
  });
  await writeLastSelection(storage, "local", {
    harness: "opencode",
    modelId: "deepseek-v4.1-flash",
    providerID: "opencode-go",
    effort: "max",
  });

  const localRecent = await readRecentSelections(storage, "local");
  assert.deepEqual(
    localRecent.map(({ harness, modelId, providerID, effort }) => ({
      harness,
      modelId,
      providerID,
      effort,
    })),
    [
      { harness: "opencode", modelId: "deepseek-v4.1-flash", providerID: "opencode-go", effort: "max" },
      { harness: "claude-code", modelId: "opus", providerID: null, effort: "high" },
    ]
  );
  assert.ok(localRecent[0].usedAt >= localRecent[1].usedAt);

  // Using the same harness/model/provider again moves it to the front with
  // the latest effort instead of duplicating the row.
  await writeLastSelection(storage, "local", {
    harness: "claude-code",
    modelId: "opus",
    effort: "low",
  });
  const reordered = await readRecentSelections(storage, "local");
  assert.deepEqual(
    reordered.map(({ harness, modelId, effort }) => ({ harness, modelId, effort })),
    [
      { harness: "claude-code", modelId: "opus", effort: "low" },
      { harness: "opencode", modelId: "deepseek-v4.1-flash", effort: "max" },
    ]
  );

  assert.deepEqual(
    (await readRecentSelections(storage, "rpi5")).map(({ harness, modelId }) => ({ harness, modelId })),
    [{ harness: "codex", modelId: "gpt-6.2-sol" }]
  );
  assert.deepEqual(
    (await readRecentSelections(storage, "other")).map(({ harness, modelId }) => ({ harness, modelId })),
    []
  );
});

test("recent selections are capped and seeded from a pre-existing last selection", async () => {
  const storage = memoryStorage();
  await writeLastSelection(storage, "local", { harness: "claude-code", modelId: "seeded", effort: "high" });
  // Drop the recent list to mimic data stored before recents existed.
  for (const key of [...storage.map.keys()]) {
    if (key.includes("recentSelections")) storage.map.delete(key);
  }
  const seeded = await readRecentSelections(storage, "local");
  assert.deepEqual(seeded, [
    { harness: "claude-code", modelId: "seeded", providerID: null, effort: "high", usedAt: 0 },
  ]);

  await rememberRecentSelection(storage, "local", { harness: "codex", modelId: "newest", providerID: null, effort: "low" });
  for (let i = 0; i < RECENT_SELECTION_LIMIT + 3; i += 1) {
    await rememberRecentSelection(storage, "local", {
      harness: "claude-code",
      modelId: `model-${i}`,
      providerID: null,
      effort: "high",
    });
  }
  const recent = await readRecentSelections(storage, "local");
  assert.equal(recent.length, RECENT_SELECTION_LIMIT);
  assert.equal(recent[0].modelId, `model-${RECENT_SELECTION_LIMIT + 2}`);
  assert.equal(recent.some((item) => item.modelId === "seeded"), false);

  storage.map.set("agent-chat.recentSelections.v1.local", {
    selections: [{ harness: "", modelId: "bad" }, { harness: "codex", modelId: "ok" }, null],
  });
  assert.deepEqual(
    (await readRecentSelections(storage, "local")).map(({ harness, modelId }) => ({ harness, modelId })),
    [{ harness: "codex", modelId: "ok" }]
  );
});

test("recentCatalogEntries maps recent selections to catalog entries with last effort", async () => {
  const catalog = await fullCatalog();
  const recent = [
    { harness: "opencode", modelId: "deepseek-v4.1-flash", providerID: "opencode-go", effort: "MAX" },
    { harness: "claude-code", modelId: "retired-model", providerID: null, effort: "high" },
    { harness: "codex", modelId: "gpt-6.2-sol", providerID: null, effort: "not-a-level" },
    { harness: "dirigible", modelId: "blimp", providerID: null, effort: "high" },
    { harness: "claude-code", modelId: "opus", providerID: null, effort: null },
  ];
  const mapped = recentCatalogEntries(catalog.entries, recent);
  assert.deepEqual(
    mapped.map(({ entry, effort }) => ({ key: entry.key, effort })),
    [
      { key: "opencode:opencode-go:deepseek-v4.1-flash", effort: "max" },
      { key: "codex::gpt-6.2-sol", effort: null },
      { key: "claude-code::opus", effort: null },
    ]
  );
  assert.deepEqual(recentCatalogEntries(catalog.entries, []), []);
  assert.deepEqual(recentCatalogEntries([], recent), []);
});
