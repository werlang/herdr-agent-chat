import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildPortableDigest,
  writeHandoffArtifact,
  wrapHandoffPrompt,
  unwrapHandoffPrompt,
} from "../mods/agent-chat/portable-handoff.js";
import { agentReference } from "../mods/agent-chat/agent-reference.js";

const REF = agentReference({
  address: "t9",
  app: "claude-code",
  state: "idle",
  title: "Portable handoff",
  cwd: "/src/agent-chat",
});

function smallBlocks() {
  return [
    { type: "user", text: "Build the portable handoff engine for agent-chat." },
    {
      type: "tool_group",
      summary: "Changed 1 file and ran 1 command",
      tools: [
        {
          name: "Edit",
          action: "edit",
          input: { file_path: "mods/agent-chat/portable-handoff.js", old_string: "a", new_string: "a\nb" },
          status: "done",
          changedFiles: ["mods/agent-chat/portable-handoff.js"],
        },
        { name: "Bash", action: "command", input: { command: "npm test" }, status: "done" },
      ],
      changedFiles: ["mods/agent-chat/portable-handoff.js"],
      changes: [{ file: "mods/agent-chat/portable-handoff.js", added: 1, removed: 0 }],
      hasFailure: false,
    },
    {
      type: "assistant",
      text: "Implemented the portable handoff engine.",
      changedFiles: ["mods/agent-chat/portable-handoff.js"],
      changes: [{ file: "mods/agent-chat/portable-handoff.js", added: 99, removed: 0 }],
    },
    { type: "user", text: "Now add unit tests." },
    { type: "notice", tone: "error", text: "One test failed: budget overflow" },
    {
      type: "assistant",
      text: "Added the unit tests and fixed the budget.",
      changedFiles: ["test/portable-handoff.test.js"],
      changes: [{ file: "test/portable-handoff.test.js", added: 40, removed: 2 }],
    },
  ];
}

test("small conversation digest keeps goal, edits, turns and full transcript", () => {
  const blocks = smallBlocks();
  const result = buildPortableDigest({
    blocks,
    maxChars: 12000,
    previousRef: REF,
    handoffPath: "/tmp/herdr-handoff.abc/handoff.md",
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  assert.ok(result.digest.length <= 12000);
  assert.equal(result.stats.totalTurns, 2);
  assert.equal(result.stats.includedTurns, 2);
  assert.equal(result.stats.omittedTurns, 0);
  assert.equal(result.stats.charCount, result.digest.length);
  assert.match(result.digest, /## Initial goal/);
  assert.match(result.digest, /Build the portable handoff engine/);
  assert.match(result.digest, /## Edited files/);
  assert.match(result.digest, /mods\/agent-chat\/portable-handoff\.js \(\+100 −0\)/);
  assert.match(result.digest, /test\/portable-handoff\.test\.js \(\+40 −2\)/);
  assert.match(result.digest, /Now add unit tests/);
  assert.match(result.digest, /One test failed: budget overflow/);
  assert.match(result.digest, /Added the unit tests and fixed the budget/);
  assert.equal(result.digest.includes("earlier turns omitted"), false);
  assert.deepEqual(result.stats.editedFiles, [
    { file: "mods/agent-chat/portable-handoff.js", added: 100, removed: 0 },
    { file: "test/portable-handoff.test.js", added: 40, removed: 2 },
  ]);
  assert.match(result.fullTranscript, /# Portable handoff transcript/);
  assert.match(result.fullTranscript, /Build the portable handoff engine/);
  assert.match(result.fullTranscript, /Implemented the portable handoff engine\./);
  assert.match(result.fullTranscript, /One test failed: budget overflow/);
  assert.equal(result.fullTranscript.includes("…"), false);
});

test("digest is deterministic for the same input", () => {
  const options = {
    blocks: smallBlocks(),
    maxChars: 2000,
    previousRef: REF,
    handoffPath: "/tmp/herdr-handoff.x/handoff.md",
    fromLabel: "Claude Code",
    toLabel: "OpenCode",
  };
  assert.deepEqual(buildPortableDigest(options), buildPortableDigest(options));
});

function largeBlocks(count = 40) {
  const blocks = [{ type: "user", text: "INITIAL GOAL: migrate the chat to portable handoffs." }];
  blocks.push({
    type: "assistant",
    text: "Starting the migration.",
    changes: [{ file: "src/goal.js", added: 12, removed: 1 }],
  });
  for (let i = 1; i < count; i++) {
    blocks.push({ type: "user", text: `Prompt ${i}: ${"work item ".repeat(20)}` });
    blocks.push({
      type: "tool_group",
      summary: "Ran 2 commands",
      tools: [
        { name: "Bash", action: "command", input: { command: "npm test" }, status: "done" },
        {
          name: "Edit",
          action: "edit",
          input: { file_path: `src/file-${i % 3}.js`, old_string: "x", new_string: "y\nz" },
          status: "done",
          changedFiles: [`src/file-${i % 3}.js`],
        },
      ],
      changedFiles: [`src/file-${i % 3}.js`],
      changes: [{ file: `src/file-${i % 3}.js`, added: 2, removed: 1 }],
      hasFailure: false,
    });
    blocks.push({
      type: "assistant",
      text: `Reply ${i}: ${"detailed explanation ".repeat(25)} done.`,
    });
  }
  blocks.push({ type: "notice", tone: "warning", text: `Latest warning ${count - 1}` });
  blocks.push({ type: "assistant", text: `Latest final answer ${count - 1}` });
  return blocks;
}

test("large conversation stays strictly within maxChars and inserts an omission marker", () => {
  const blocks = largeBlocks(40);
  const path = "/tmp/herdr-handoff.abc123/handoff.md";
  const result = buildPortableDigest({
    blocks,
    maxChars: 1500,
    previousRef: REF,
    handoffPath: path,
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  assert.ok(result.digest.length <= 1500, `digest is ${result.digest.length} chars`);
  assert.equal(result.stats.charCount, result.digest.length);
  assert.equal(result.stats.totalTurns, 40);
  assert.equal(result.stats.includedTurns + result.stats.omittedTurns, 40);
  assert.ok(result.stats.omittedTurns > 0);
  assert.match(result.digest, /INITIAL GOAL: migrate the chat/);
  assert.match(result.digest, /src\/goal\.js/);
  assert.match(result.digest, /src\/file-0\.js/);
  assert.match(result.digest, new RegExp(`${result.stats.omittedTurns} earlier turns omitted`));
  assert.ok(result.digest.includes(path));
  assert.ok(result.digest.includes(REF));
  assert.match(result.digest, /Latest final answer 39/);
  assert.match(result.fullTranscript, /Reply 1: /);
  assert.match(result.fullTranscript, /Latest final answer 39/);
  assert.ok(result.fullTranscript.length > 1500);

  const again = buildPortableDigest({
    blocks,
    maxChars: 1500,
    previousRef: REF,
    handoffPath: path,
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  assert.equal(again.digest, result.digest);
});

test("strict budget holds down to maxChars 500 while preserving goal, files and marker", () => {
  const blocks = largeBlocks(40);
  const path = "/tmp/herdr-handoff.q1w2e3r4/handoff.md";
  for (const maxChars of [500, 800, 1200, 2400]) {
    const result = buildPortableDigest({
      blocks,
      maxChars,
      previousRef: REF,
      handoffPath: path,
      fromLabel: "Claude Code",
      toLabel: "Codex",
    });
    assert.ok(result.digest.length <= maxChars, `maxChars=${maxChars} produced ${result.digest.length}`);
    assert.equal(result.stats.charCount, result.digest.length);
    assert.match(result.digest, /INITIAL GOAL:/);
    assert.match(result.digest, /\(omitted|\d+ earlier turns omitted/);
    assert.ok(result.digest.includes(path), `path missing at maxChars=${maxChars}`);
    assert.ok(result.digest.includes("t9 — herdr"), `previous reference missing at maxChars=${maxChars}`);
  }
});

test("a huge initial goal is capped in the digest but full in the transcript", () => {
  const hugeGoal = `Start of huge goal. ${"context ".repeat(5000)} END-OF-GOAL`;
  const result = buildPortableDigest({
    blocks: [
      { type: "user", text: hugeGoal },
      { type: "assistant", text: "Acknowledged." },
    ],
    maxChars: 1000,
    previousRef: REF,
    handoffPath: "/tmp/herdr-handoff.huge/handoff.md",
  });
  assert.ok(result.digest.length <= 1000);
  assert.match(result.digest, /Start of huge goal\./);
  assert.equal(result.digest.includes("END-OF-GOAL"), false);
  assert.ok(result.fullTranscript.includes("END-OF-GOAL"));
  assert.ok(result.fullTranscript.includes(hugeGoal));
  assert.equal(result.stats.totalTurns, 1);
  assert.equal(result.stats.includedTurns, 1);
});

test("edited files are deduplicated from reply changes and edit tools, merging deltas", () => {
  const blocks = [
    { type: "user", text: "Edit the files." },
    {
      type: "tool",
      name: "Edit",
      action: "edit",
      input: { file_path: "a.js", old_string: "old", new_string: "new\nmore" },
      changedFiles: ["a.js"],
      status: "done",
    },
    {
      type: "tool_group",
      summary: "Changed 1 file",
      tools: [
        {
          name: "Edit",
          action: "edit",
          input: { file_path: "a.js", old_string: "old", new_string: "new\nmore" },
          changedFiles: ["a.js"],
          status: "done",
        },
      ],
      changedFiles: ["a.js"],
      changes: [{ file: "a.js", added: 2, removed: 1 }],
    },
    {
      type: "assistant",
      text: "Done.",
      changedFiles: ["a.js", "b.js"],
      changes: [{ file: "b.js", added: 5, removed: 0 }],
    },
  ];
  const result = buildPortableDigest({
    blocks,
    maxChars: 4000,
    previousRef: REF,
    handoffPath: "/tmp/herdr-handoff.edit/handoff.md",
  });
  assert.deepEqual(result.stats.editedFiles, [
    { file: "a.js", added: 4, removed: 2 },
    { file: "b.js", added: 5, removed: 0 },
  ]);
  assert.match(result.digest, /a\.js \(\+4 −2\)/);
  assert.match(result.digest, /b\.js \(\+5 −0\)/);
});

test("empty blocks produce a valid empty transcript and stats", () => {
  const result = buildPortableDigest({ blocks: [], maxChars: 500 });
  assert.equal(result.stats.totalTurns, 0);
  assert.equal(result.stats.includedTurns, 0);
  assert.equal(result.stats.omittedTurns, 0);
  assert.deepEqual(result.stats.editedFiles, []);
  assert.equal(result.stats.charCount, result.digest.length);
  assert.ok(result.digest.length <= 500);
  assert.match(result.fullTranscript, /# Portable handoff transcript/);
});

test("wrapHandoffPrompt builds a complete envelope followed by two newlines and the prompt", () => {
  const prompt = "Continue where the previous agent left off.";
  const digest = "# Handoff context\n\nDid stuff.";
  const handoffPath = "/tmp/herdr-handoff.abcd/handoff.md";
  const wrapped = wrapHandoffPrompt({
    userPrompt: prompt,
    digest,
    previousRef: REF,
    handoffPath,
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  assert.ok(wrapped.startsWith("<handoff-context "));
  assert.ok(wrapped.endsWith(`\n\n${prompt}`));
  assert.match(wrapped, /from-label="Claude Code"/);
  assert.match(wrapped, /to-label="Codex"/);
  assert.ok(wrapped.includes(digest));
  assert.ok(wrapped.includes("can be inspected via `hc get` and `hc read`"));
  assert.ok(wrapped.includes("inspect"));
  assert.ok(wrapped.includes("hc"));
  assert.ok(wrapped.includes(handoffPath));
  assert.ok(wrapped.includes(REF));
});

test("unwrapHandoffPrompt round-trips special characters and preserves <context> blocks", () => {
  const prompt = [
    "Fix the `parser` and `$HOME` interpolation.",
    'Quotes: "double" and \'single\'; backticks `x`; dollars $PATH ${HOME}.',
    "",
    "<context>",
    "file: mods/agent-chat/main.js",
    "a < b && c > d",
    "</context>",
    "Unicode: 🚀 ✓ — done",
  ].join("\n");
  const digest = "# Handoff context\n\nIncludes `code`, $vars, <tag> and a closing </handoff-context> inside.";
  const handoffPath = "/tmp/herdr-handoff.special/handoff.md";
  const wrapped = wrapHandoffPrompt({
    userPrompt: prompt,
    digest,
    previousRef: REF,
    handoffPath,
    fromLabel: 'Claude "Code" & Co',
    toLabel: "Codex <next>",
  });
  const result = unwrapHandoffPrompt(wrapped);
  assert.equal(result.hasHandoff, true);
  assert.equal(result.prompt, prompt);
  assert.equal(result.meta.fromLabel, 'Claude "Code" & Co');
  assert.equal(result.meta.toLabel, "Codex <next>");
  assert.equal(result.meta.previousRef, REF);
  assert.equal(result.meta.handoffPath, handoffPath);
  assert.match(result.meta.body, /Includes `code`, \$vars/);
  assert.ok(result.meta.body.includes("closing &lt;/handoff-context&gt;"));
});

test("unwrapHandoffPrompt leaves non-enveloped text untouched", () => {
  assert.deepEqual(unwrapHandoffPrompt("plain prompt\n\n<context>\nfile: a.js\n</context>"), {
    prompt: "plain prompt\n\n<context>\nfile: a.js\n</context>",
    hasHandoff: false,
    meta: null,
  });
  assert.deepEqual(unwrapHandoffPrompt(""), { prompt: "", hasHandoff: false, meta: null });
  assert.deepEqual(unwrapHandoffPrompt(null), { prompt: "", hasHandoff: false, meta: null });
  assert.deepEqual(unwrapHandoffPrompt(undefined), { prompt: "", hasHandoff: false, meta: null });
  const malformed = "<handoff-context from-label=\"x\">no closing tag";
  assert.deepEqual(unwrapHandoffPrompt(malformed), {
    prompt: malformed,
    hasHandoff: false,
    meta: null,
  });
});

test("wrapHandoffPrompt resolves an agentReference info object", () => {
  const wrapped = wrapHandoffPrompt({
    userPrompt: "go",
    digest: "d",
    previousRef: { address: "rpi5/t7", machine: "rpi5", app: "opencode", state: "idle" },
    handoffPath: "/tmp/h/handoff.md",
    fromLabel: "OpenCode",
    toLabel: "Codex",
  });
  const result = unwrapHandoffPrompt(wrapped);
  assert.equal(result.prompt, "go");
  assert.equal(result.meta.previousRef, "rpi5/t7 — herdr · opencode idle · hc: get/read/send/wait rpi5/t7");
});

function fakeWriteExec({ dir = "/tmp/herdr-handoff.fake123", tempCode = 0, writeCode = 0, writeStderr = "" } = {}) {
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "mktemp") {
      return tempCode === 0
        ? { code: 0, stdout: `${dir}\n`, stderr: "" }
        : { code: tempCode, stdout: "", stderr: "mktemp failed" };
    }
    if (command === "sh") {
      return writeCode === 0
        ? { code: 0, stdout: "", stderr: "" }
        : { code: writeCode, stdout: "", stderr: writeStderr || "write failed" };
    }
    throw new Error(`unexpected command ${command}`);
  };
  return { calls, exec };
}

test("writeHandoffArtifact writes full content safely via base64 on the local machine", async () => {
  const { calls, exec } = fakeWriteExec();
  const fullTranscript = [
    "# Portable handoff transcript",
    "Quote ' \" backtick ` echo $(rm -rf nope) ${HOME} $PATH",
    "Line with newlines\n\nand unicode 🚀",
  ].join("\n");
  const digest = "# Handoff context\n\nDigest with `code` and $dollars.";
  const result = await writeHandoffArtifact({ exec, on: null, fullTranscript, digest });
  assert.equal(result.path, "/tmp/herdr-handoff.fake123/handoff.md");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, "mktemp");
  assert.deepEqual(calls[0].args, ["-d", "/tmp/herdr-handoff.XXXXXXXX"]);
  assert.deepEqual(calls[0].options, { on: null });
  assert.equal(calls[1].command, "sh");
  assert.deepEqual(calls[1].options, { on: null });
  const [flag, script, name, path, ...chunks] = calls[1].args;
  assert.equal(flag, "-c");
  assert.equal(name, "handoff");
  assert.equal(path, result.path);
  assert.match(script, /umask 077/);
  assert.ok(chunks.length >= 1);
  for (const chunk of chunks) assert.match(chunk, /^[A-Za-z0-9+/=]*$/);
  const decoded = Buffer.from(chunks.join(""), "base64").toString("utf8");
  assert.ok(decoded.includes(fullTranscript));
  assert.ok(decoded.includes(digest));
  assert.equal(decoded.includes("\u0000"), false);
});

test("writeHandoffArtifact forwards remote { on } and chunks large content", async () => {
  const { calls, exec } = fakeWriteExec({ dir: "/tmp/herdr-handoff.remote99/" });
  const fullTranscript = `A"b\`c$d\n${"x".repeat(140000)}\nTHE-END`;
  const result = await writeHandoffArtifact({
    exec,
    on: "rpi5",
    fullTranscript,
    digest: "digest text",
  });
  assert.equal(result.path, "/tmp/herdr-handoff.remote99/handoff.md");
  assert.deepEqual(calls[0].options, { on: "rpi5" });
  assert.deepEqual(calls[1].options, { on: "rpi5" });
  const chunks = calls[1].args.slice(4);
  assert.ok(chunks.length > 1, "large content is split across exec args");
  for (const chunk of chunks) assert.ok(chunk.length <= 50000);
  const decoded = Buffer.from(chunks.join(""), "base64").toString("utf8");
  assert.ok(decoded.includes(fullTranscript));
  assert.equal(decoded.includes("THE-END"), true);
});

test("writeHandoffArtifact fails clearly when directory creation or write fails", async () => {
  const tempFail = fakeWriteExec({ tempCode: 1 });
  await assert.rejects(() => writeHandoffArtifact({ exec: tempFail.exec }), /Could not create handoff directory: mktemp failed/);

  const emptyDir = fakeWriteExec({ dir: "" });
  await assert.rejects(() => writeHandoffArtifact({ exec: emptyDir.exec }), /Could not create handoff directory/);

  const writeFail = fakeWriteExec({ writeCode: 2, writeStderr: "disk full" });
  await assert.rejects(
    () => writeHandoffArtifact({ exec: writeFail.exec, fullTranscript: "x", digest: "y" }),
    /Could not write handoff artifact: disk full/
  );

  const throwing = async (command) => {
    if (command === "mktemp") throw new Error("no shell");
    return { code: 0, stdout: "" };
  };
  await assert.rejects(() => writeHandoffArtifact({ exec: throwing }), /Could not create handoff directory: no shell/);

  await assert.rejects(() => writeHandoffArtifact({ exec: null }), /requires an exec function/);
});

test("writeHandoffArtifact accepts an already built digest/transcript pair", async () => {
  const { calls, exec } = fakeWriteExec();
  const built = buildPortableDigest({
    blocks: smallBlocks(),
    maxChars: 1200,
    previousRef: REF,
    handoffPath: "/tmp/herdr-handoff.fake123/handoff.md",
    fromLabel: "Claude Code",
    toLabel: "Codex",
  });
  await writeHandoffArtifact({
    exec,
    fullTranscript: built.fullTranscript,
    digest: built.digest,
  });
  const decoded = Buffer.from(calls[1].args.slice(4).join(""), "base64").toString("utf8");
  assert.ok(decoded.includes(built.digest));
  assert.ok(decoded.includes(built.fullTranscript));
});
