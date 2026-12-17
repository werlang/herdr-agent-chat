import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  HARNESSES,
  buildHcRunArgs,
  buildLaunchSpec,
  detectInstalledHarnesses,
  getHarness,
  normalizeHarnessId,
  parseHcRunOutput,
} from "../mods/agent-chat/harness-registry.js";

function fakeExec(result, calls = []) {
  return async (command, args, options) => {
    calls.push({ command, args, options });
    return typeof result === "function" ? result(command, args, options) : result;
  };
}

test("canonical harness metadata covers the five harnesses and aliases normalize", () => {
  assert.deepEqual(
    HARNESSES.map((harness) => [harness.id, harness.bin]),
    [
      ["claude-code", "claude"],
      ["codex", "codex"],
      ["opencode", "opencode"],
      ["copilot", "copilot"],
      ["antigravity", "agy"],
    ]
  );
  for (const harness of HARNESSES) {
    assert.ok(harness.label);
    assert.ok(harness.icon);
    assert.equal(typeof harness.supportsRuntimeSwitch, "boolean");
    assert.ok(Array.isArray(harness.aliases));
  }
  assert.equal(normalizeHarnessId("claude"), "claude-code");
  assert.equal(normalizeHarnessId("Claude Code"), "claude-code");
  assert.equal(normalizeHarnessId("claude_code"), "claude-code");
  assert.equal(normalizeHarnessId("agy"), "antigravity");
  assert.equal(normalizeHarnessId("AGY"), "antigravity");
  assert.equal(normalizeHarnessId("github-copilot"), "copilot");
  assert.equal(normalizeHarnessId("open-code"), "opencode");
  assert.equal(normalizeHarnessId(""), "");
  assert.equal(normalizeHarnessId("aider"), "aider");
  assert.equal(getHarness("claude").id, "claude-code");
  assert.equal(getHarness("agy").id, "antigravity");
  assert.equal(getHarness("aider"), null);
});

test("detectInstalledHarnesses runs one shell command and orders installed canonically", async () => {
  const calls = [];
  const exec = fakeExec(
    {
      code: 0,
      stdout: [
        "codex\t/opt/bin/codex",
        "claude\t/usr/local/bin/claude",
        "noise without a tab",
        "agy\t/bin/agy",
      ].join("\n"),
    },
    calls
  );
  const result = await detectInstalledHarnesses({ exec });
  assert.deepEqual(result, {
    installed: ["claude-code", "codex", "antigravity"],
    paths: {
      "claude-code": "/usr/local/bin/claude",
      codex: "/opt/bin/codex",
      antigravity: "/bin/agy",
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "sh");
  assert.equal(calls[0].args[0], "-lc");
  assert.deepEqual(calls[0].options, { on: null });
  const script = calls[0].args[1];
  assert.ok(script.includes("command -v"));
  const syntax = spawnSync("sh", ["-n", "-c", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, `detection script must be valid sh: ${syntax.stderr}`);
  for (const bin of ["claude", "codex", "opencode", "copilot", "agy"]) {
    assert.ok(script.includes(bin), `detection script should check ${bin}`);
  }
});

test("detectInstalledHarnesses supports remote machines and partial installs", async () => {
  const calls = [];
  const exec = fakeExec(
    { code: 0, stdout: "opencode\t/usr/bin/opencode\ncopilot\t/usr/bin/copilot\n" },
    calls
  );
  const result = await detectInstalledHarnesses({ exec, on: "rpi5" });
  assert.deepEqual(result, {
    installed: ["opencode", "copilot"],
    paths: { opencode: "/usr/bin/opencode", copilot: "/usr/bin/copilot" },
  });
  assert.deepEqual(calls[0].options, { on: "rpi5" });

  // Missing binaries produce no lines and still leave the command successful.
  const none = await detectInstalledHarnesses({ exec: fakeExec({ code: 0, stdout: "" }) });
  assert.deepEqual(none, { installed: [], paths: {} });

  await assert.rejects(
    detectInstalledHarnesses({
      exec: fakeExec({ code: 127, stdout: "", stderr: "sh unavailable" }),
    }),
    /Harness detection failed: sh unavailable/
  );
});

test("buildLaunchSpec builds exact flags for claude-code, codex and copilot", () => {
  assert.deepEqual(buildLaunchSpec({ harness: "claude", modelId: "opus", effort: "high" }), {
    argv: ["claude", "--model", "opus", "--effort", "high"],
    needsSessionPrecreate: false,
  });
  assert.deepEqual(buildLaunchSpec({ harness: "claude-code" }), {
    argv: ["claude"],
    needsSessionPrecreate: false,
  });
  assert.deepEqual(buildLaunchSpec({ harness: "codex", modelId: "gpt-6.2-sol", effort: "xhigh" }), {
    argv: ["codex", "-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="xhigh"'],
    needsSessionPrecreate: false,
  });
  assert.deepEqual(buildLaunchSpec({ harness: "codex", modelId: "gpt-6.2-sol" }), {
    argv: ["codex", "-m", "gpt-6.2-sol"],
    needsSessionPrecreate: false,
  });
  assert.deepEqual(
    buildLaunchSpec({ harness: "copilot", modelId: "claude-sonnet-5.5", effort: "medium" }),
    {
      argv: ["copilot", "--model", "claude-sonnet-5.5", "--reasoning-effort", "medium"],
      needsSessionPrecreate: false,
    }
  );
});

test("buildLaunchSpec handles agy Claude vs Gemini effort rules", () => {
  // Claude models carry effort in the suffixed id and reject --effort.
  assert.deepEqual(
    buildLaunchSpec({ harness: "antigravity", modelId: "claude-opus-5-5-medium", effort: "medium" }),
    { argv: ["agy", "--model", "claude-opus-5-5-medium"], needsSessionPrecreate: false }
  );
  assert.deepEqual(
    buildLaunchSpec({ harness: "agy", modelId: "claude-opus-5-5", effort: "medium" }),
    { argv: ["agy", "--model", "claude-opus-5-5-medium"], needsSessionPrecreate: false }
  );
  // An exact suffixed Gemini id is preferred as provided.
  assert.deepEqual(
    buildLaunchSpec({ harness: "antigravity", modelId: "gemini-4-neon-low", effort: "high" }),
    { argv: ["agy", "--model", "gemini-4-neon-low"], needsSessionPrecreate: false }
  );
  // A resolvable Gemini family + effort resolves to the suffixed id.
  assert.deepEqual(
    buildLaunchSpec({ harness: "antigravity", modelId: "gemini-4-neon", effort: "low" }),
    { argv: ["agy", "--model", "gemini-4-neon-low"], needsSessionPrecreate: false }
  );
  // An unencodable level keeps the family and passes --effort.
  assert.deepEqual(
    buildLaunchSpec({ harness: "antigravity", modelId: "gemini-4-neon", effort: "max" }),
    { argv: ["agy", "--model", "gemini-4-neon", "--effort", "max"], needsSessionPrecreate: false }
  );
  assert.deepEqual(buildLaunchSpec({ harness: "antigravity", modelId: "gemini-4-neon" }), {
    argv: ["agy", "--model", "gemini-4-neon"],
    needsSessionPrecreate: false,
  });
  // Claude never receives --effort, even for levels without a suffix rule.
  const claudeMax = buildLaunchSpec({ harness: "antigravity", modelId: "claude-opus-5-5", effort: "max" });
  assert.deepEqual(claudeMax.argv, ["agy", "--model", "claude-opus-5-5-max"]);
  assert.ok(!claudeMax.argv.includes("--effort"));
});

test("buildLaunchSpec pre-creates an OpenCode session when a model is chosen without one", () => {
  assert.deepEqual(
    buildLaunchSpec({
      harness: "opencode",
      modelId: "glm-5.3",
      providerID: "opencode-go",
      effort: "high",
      sessionId: "ses_1",
    }),
    { argv: ["opencode", "--session", "ses_1"], needsSessionPrecreate: false }
  );
  assert.deepEqual(
    buildLaunchSpec({ harness: "opencode", modelId: "glm-5.3", providerID: "opencode-go", effort: "high" }),
    {
      argv: ["opencode"],
      needsSessionPrecreate: true,
      precreateModel: { id: "glm-5.3", providerID: "opencode-go", variant: "high" },
    }
  );
  assert.deepEqual(buildLaunchSpec({ harness: "opencode", modelId: "glm-5.3", providerID: "opencode-go" }), {
    argv: ["opencode"],
    needsSessionPrecreate: true,
    precreateModel: { id: "glm-5.3", providerID: "opencode-go", variant: "default" },
  });
  assert.deepEqual(buildLaunchSpec({ harness: "opencode", modelId: "glm-5.3" }), {
    argv: ["opencode"],
    needsSessionPrecreate: true,
    precreateModel: { id: "glm-5.3", providerID: null, variant: "default" },
  });
  assert.deepEqual(buildLaunchSpec({ harness: "opencode" }), {
    argv: ["opencode"],
    needsSessionPrecreate: false,
  });
  // The top-level TUI never receives --model.
  for (const spec of [
    buildLaunchSpec({ harness: "opencode", modelId: "glm", providerID: "go" }),
    buildLaunchSpec({ harness: "opencode", modelId: "glm", sessionId: "ses_1" }),
    buildLaunchSpec({ harness: "opencode" }),
  ]) {
    assert.ok(!spec.argv.includes("--model"));
  }
});

test("launch specs use standard permissions and reject unknown harnesses", () => {
  for (const harness of ["claude-code", "codex", "opencode", "copilot", "antigravity"]) {
    const spec = buildLaunchSpec({
      harness,
      modelId: harness === "antigravity" ? "gemini-4-neon" : "model",
      effort: "high",
    });
    for (const arg of spec.argv) {
      assert.ok(!arg.includes("dangerously-skip-permissions"));
      assert.notEqual(arg, "--auto");
    }
  }
  assert.throws(() => buildLaunchSpec({ harness: "aider", modelId: "x" }), /Unknown harness/);
});

test("buildHcRunArgs builds the exact hc run --bg argv for local and remote", () => {
  assert.deepEqual(buildHcRunArgs({ argv: ["claude", "--model", "opus"], cwd: "/work/app" }), [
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
    "opus",
  ]);
  assert.deepEqual(
    buildHcRunArgs({
      argv: ["opencode"],
      cwd: "/work/app",
      on: "rpi5",
      labels: { "agent-chat": "conv", harness: "opencode" },
    }),
    [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      "--outlive-parent",
      "--keep",
      "--cwd",
      "/work/app",
      "--on",
      "rpi5",
      "--label",
      "agent-chat=conv",
      "--label",
      "harness=opencode",
      "--",
      "opencode",
    ]
  );
  assert.deepEqual(buildHcRunArgs({ argv: ["codex"] }), [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--outlive-parent",
    "--keep",
    "--",
    "codex",
  ]);
  assert.deepEqual(
    buildHcRunArgs({ argv: ["codex"], labels: [["role", "worker"], "step=2"] }).slice(-6),
    ["--label", "role=worker", "--label", "step=2", "--", "codex"]
  );
});

test("parseHcRunOutput parses the Day-1 recording shape", () => {
  const line =
    '{"address":"t1nnn","agent":"sh","cwd":"/Users/pablowerlang/Documents/Workspaces/herdr/herdr-agent-chat","state":"live","turn":0}';
  const parsed = parseHcRunOutput(`${line}\n`);
  assert.equal(parsed.address, "t1nnn");
  assert.equal(parsed.state, "live");
  assert.deepEqual(parsed.raw, JSON.parse(line));
  const remote = parseHcRunOutput('{"address":"rpi5/t16r","state":"live"}');
  assert.equal(remote.address, "rpi5/t16r");
  assert.equal(remote.state, "live");
});

test("parseHcRunOutput rejects invalid output with a clear message", () => {
  for (const bad of ["", "not json", "[]", "{}", '{"address":"t1"}', '{"state":"live"}']) {
    assert.throws(() => parseHcRunOutput(bad), /hc run/);
  }
});
