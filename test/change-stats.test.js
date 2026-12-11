import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lineDelta,
  lineDiff,
  patchDiffs,
  fileDiff,
  turnTools,
  patchChanges,
  toolChanges,
  summarizeChanges,
  changeTotals,
} from "../mods/agent-chat/change-stats.js";
import { itemsToBlocks } from "../mods/agent-chat/transcript-blocks.js";

test("lineDelta counts only the lines an edit changed", () => {
  assert.deepEqual(lineDelta("a\nb\nc\n", "a\nB\nc\nd\n"), { added: 2, removed: 1 });
  assert.deepEqual(lineDelta("", "x\ny"), { added: 2, removed: 0 });
  assert.deepEqual(lineDelta("x\ny", ""), { added: 0, removed: 2 });
  assert.deepEqual(lineDelta("same", "same"), { added: 0, removed: 0 });
});

test("patchChanges reads apply_patch envelopes per file and skips headers", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.js",
    "@@ function a",
    "-old",
    "+new",
    "+more",
    "*** Add File: src/b.js",
    "+one",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(patchChanges(patch), [
    { file: "src/a.js", added: 2, removed: 1 },
    { file: "src/b.js", added: 1, removed: 0 },
  ]);
});

test("patchChanges reads unified diffs, ignoring the --- and +++ headers", () => {
  const diff = ["--- a/x.js", "+++ b/x.js", "@@ -1,2 +1,2 @@", " keep", "-gone", "+here"].join("\n");
  assert.deepEqual(patchChanges(diff), [{ file: "x.js", added: 1, removed: 1 }]);
});

test("toolChanges reads each harness's edit shape", () => {
  assert.deepEqual(
    toolChanges({ name: "Edit", input: { file_path: "/r/a.js", old_string: "x", new_string: "y\nz" } }),
    [{ file: "/r/a.js", added: 2, removed: 1 }]
  );
  assert.deepEqual(
    toolChanges({ name: "edit", input: { filePath: "/r/b.ts", oldString: "a\nb", newString: "a" } }),
    [{ file: "/r/b.ts", added: 0, removed: 1 }]
  );
  assert.deepEqual(
    toolChanges({
      name: "MultiEdit",
      input: { file_path: "/r/c.js", edits: [{ old_string: "1", new_string: "2" }, { old_string: "", new_string: "3" }] },
    }),
    [{ file: "/r/c.js", added: 2, removed: 1 }]
  );
  assert.deepEqual(
    toolChanges({
      name: "multi_replace_file_content",
      input: { TargetFile: "/r/d.py", ReplacementChunks: [{ TargetContent: "a", ReplacementContent: "b" }] },
    }),
    [{ file: "/r/d.py", added: 1, removed: 1 }]
  );
  assert.deepEqual(toolChanges({ name: "Write", input: { file_path: "/r/e.md", content: "l1\nl2\nl3\n" } }), [
    { file: "/r/e.md", added: 3, removed: 0 },
  ]);
  assert.deepEqual(
    toolChanges({
      name: "apply_patch",
      input: { paths: ["f.js"], changes: [{ path: "f.js", diff: "@@\n-a\n+b\n+c" }] },
    }),
    [{ file: "f.js", added: 2, removed: 1 }]
  );
  assert.deepEqual(
    toolChanges({
      name: "apply_patch",
      input: { paths: ["/r/g.js"], changes: [{ path: "/r/g.js", diff: "--- a/g.js\n+++ b/g.js\n@@\n+x" }] },
    }),
    [{ file: "/r/g.js", added: 1, removed: 0 }]
  );
  assert.deepEqual(toolChanges({ name: "Bash", input: { command: "sed -i s/a/b/ x" } }), []);
});

test("summarizeChanges merges files, skips failed edits and keeps uncounted files at zero", () => {
  const tools = [
    { action: "edit", input: { file_path: "a.js", old_string: "x", new_string: "y" }, changedFiles: ["a.js"] },
    { action: "edit", input: { file_path: "a.js", old_string: "", new_string: "z" }, changedFiles: ["a.js"] },
    { action: "edit", input: { file_path: "b.js", old_string: "x", new_string: "y" }, changedFiles: ["b.js"], hasFailure: true },
    { action: "edit", input: {}, changedFiles: ["c.js"] },
    { action: "command", input: { command: "ls" } },
  ];
  const changes = summarizeChanges(tools);
  assert.deepEqual(changes, [
    { file: "a.js", added: 2, removed: 1 },
    { file: "c.js", added: 0, removed: 0 },
  ]);
  assert.deepEqual(changeTotals(changes), { files: 2, added: 2, removed: 1 });
});

test("a reply after edits carries the per-file changes", () => {
  const blocks = itemsToBlocks(
    [
      { type: "user", text: "fix it" },
      { type: "tool", name: "Edit", input: { file_path: "/r/a.js", old_string: "a", new_string: "b" }, status: "done" },
      { type: "tool", name: "Write", input: { file_path: "/r/n.js", content: "1\n2\n" }, status: "done" },
      { type: "assistant", text: "Done." },
    ],
    false
  );
  const reply = blocks.find((b) => b.type === "assistant");
  assert.deepEqual(reply.changes, [
    { file: "/r/a.js", added: 1, removed: 1 },
    { file: "/r/n.js", added: 2, removed: 0 },
  ]);
  assert.deepEqual(reply.changedFiles, ["/r/a.js", "/r/n.js"]);
});

test("an OpenCode turn's reply carries the turn's changes", () => {
  const blocks = itemsToBlocks(
    [
      { type: "user", text: "go", turn: 1 },
      { type: "tool", name: "edit", input: { filePath: "/r/x.ts", oldString: "a", newString: "b\nc" }, status: "done", turn: 2 },
      { type: "assistant", text: "Edited.", turn: 2 },
    ],
    false
  );
  const reply = blocks.find((b) => b.type === "assistant");
  assert.deepEqual(reply.changes, [{ file: "/r/x.ts", added: 2, removed: 1 }]);
});

test("patchChanges counts removed lines that start with dashes", () => {
  const sql = "--- a/q.sql\n+++ b/q.sql\n@@ -1 +1 @@\n--- old comment\n+-- new comment";
  assert.deepEqual(patchChanges(sql), [{ file: "q.sql", added: 1, removed: 1 }]);
  const envelope = "*** Begin Patch\n*** Update File: a.md\n@@\n----\n-title: x\n----\n+++ heading\n+# x\n*** End Patch";
  assert.deepEqual(patchChanges(envelope), [{ file: "a.md", added: 2, removed: 3 }]);
});

test("patchChanges counts a deleted file under its old name", () => {
  const diff = "--- a/x\n+++ b/x\n@@\n+1\n--- a/gone.js\n+++ /dev/null\n@@\n-a\n-b\n-c";
  assert.deepEqual(patchChanges(diff), [
    { file: "x", added: 1, removed: 0 },
    { file: "gone.js", added: 0, removed: 3 },
  ]);
});

test("patchChanges drops a diff -u header's timestamp", () => {
  const diff = "--- old.txt\t2024-01-01 00:00:00\n+++ new.txt\t2024-01-01 00:00:01\n@@\n+x";
  assert.deepEqual(patchChanges(diff), [{ file: "new.txt", added: 1, removed: 0 }]);
});

test("summarizeChanges skips edits reported failed", () => {
  const tools = [{ action: "edit", status: "failed", input: { file_path: "a", old_string: "x", new_string: "y" } }];
  assert.deepEqual(summarizeChanges(tools), []);
});

test("one summary per turn, under the turn's last reply", () => {
  const blocks = itemsToBlocks(
    [
      { type: "user", text: "go" },
      { type: "tool", name: "Edit", input: { file_path: "a.js", old_string: "a", new_string: "b" }, status: "done" },
      { type: "assistant", text: "Now b." },
      { type: "tool", name: "Edit", input: { file_path: "b.js", old_string: "c", new_string: "d" }, status: "done" },
      { type: "assistant", text: "Done." },
      { type: "user", text: "next" },
    ],
    false
  );
  const [first, last] = blocks.filter((b) => b.type === "assistant");
  assert.equal(first.changes, undefined);
  assert.deepEqual(last.changedFiles, ["a.js", "b.js"]);
  assert.deepEqual(changeTotals(last.changes), { files: 2, added: 2, removed: 2 });
});

test("Antigravity's write_to_file counts its content", () => {
  const blocks = itemsToBlocks(
    [
      { type: "user", text: "make it" },
      { type: "tool", name: "write_to_file", input: { TargetFile: "/r/new.py", CodeContent: "a\nb\n" }, status: "done" },
      { type: "assistant", text: "Made." },
    ],
    false
  );
  assert.deepEqual(blocks.find((b) => b.type === "assistant").changes, [{ file: "/r/new.py", added: 2, removed: 0 }]);
});


test("patchChanges reads a hunk's `--- x` / `+++ y` lines as content", () => {
  const diff = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n keep\n--- foo\n+++ bar\n--- a/g\n+++ b/g\n@@ -1 +1 @@\n-x\n+y";
  assert.deepEqual(patchChanges(diff), [
    { file: "f", added: 1, removed: 1 },
    { file: "g", added: 1, removed: 1 },
  ]);
});

test("a failed edit is not counted among the files a turn changed", () => {
  const edit = (file, status) => ({ type: "tool", name: "Edit", input: { file_path: file, old_string: "a", new_string: "b\nc" }, status });
  for (const items of [
    // Each edit on its own row.
    [{ type: "user", text: "go" }, { type: "assistant", text: "A" }, edit("/a.js", "done"), { type: "assistant", text: "B" }, edit("/b.js", "error"), { type: "assistant", text: "C" }],
    // Both in one section.
    [{ type: "user", text: "go" }, edit("/a.js", "done"), edit("/b.js", "error"), { type: "assistant", text: "C" }],
  ]) {
    const reply = itemsToBlocks(items, false).filter((b) => b.type === "assistant").at(-1);
    assert.deepEqual(reply.changedFiles, ["/a.js"]);
    assert.deepEqual(changeTotals(reply.changes), { files: 1, added: 2, removed: 1 });
  }
});

test("a new prompt starts a new turn's summary", () => {
  const blocks = itemsToBlocks(
    [
      { type: "user", text: "one" },
      { type: "tool", name: "Edit", input: { file_path: "a.js", old_string: "a", new_string: "b" }, status: "done" },
      { type: "assistant", text: "First." },
      { type: "user", text: "two" },
      { type: "assistant", text: "Second." },
    ],
    false
  );
  const [first, second] = blocks.filter((b) => b.type === "assistant");
  assert.deepEqual(first.changedFiles, ["a.js"]);
  assert.equal(second.changedFiles, undefined);
});

test("an apply_patch envelope has no diff headers: `--- x` / `+++ y` are content", () => {
  const envelope = "*** Begin Patch\n*** Update File: notes.md\n@@\n--- old rule\n+++ new rule\n*** End Patch";
  assert.deepEqual(patchChanges(envelope), [{ file: "notes.md", added: 1, removed: 1 }]);
});

test("a hunk without counts spans one line on each side", () => {
  // `@@ -1 +1 @@` is one old and one new line: the next pair is a header.
  const diff = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d";
  assert.deepEqual(patchChanges(diff), [
    { file: "x", added: 1, removed: 1 },
    { file: "y", added: 1, removed: 1 },
  ]);
});

test("`\\ No newline at end of file` takes no line from its hunk", () => {
  const diff = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n--- a/y\n+++ b/y\n@@ -0,0 +1 @@\n+z";
  assert.deepEqual(patchChanges(diff), [
    { file: "x", added: 1, removed: 1 },
    { file: "y", added: 1, removed: 0 },
  ]);
});

test("a hunk without counts holds its line: a `-- a` → `++ b` change is content", () => {
  assert.deepEqual(patchChanges("--- a/f\n+++ b/f\n@@ -1 +1 @@\n--- a\n+++ b"), [{ file: "f", added: 1, removed: 1 }]);
});

test("lineDiff keeps shared lines as context and aligns the rest", () => {
  assert.deepEqual(lineDiff("a\nb\nc\n", "a\nB\nc\nd\n"), [
    { kind: " ", text: "a" },
    { kind: "-", text: "b" },
    { kind: "+", text: "B" },
    { kind: " ", text: "c" },
    { kind: "+", text: "d" },
  ]);
  // A kept line between two changes stays in place.
  assert.deepEqual(
    lineDiff("x\nkeep\ny", "X\nkeep\nY").map((l) => l.kind + l.text),
    ["-x", "+X", " keep", "-y", "+Y"]
  );
});

test("patchDiffs keeps a hunk's lines and marks the gap between hunks", () => {
  const diff = "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n@@ -9 +9 @@\n-x\n+y";
  assert.deepEqual(patchDiffs(diff), [
    {
      file: "f",
      lines: [
        { kind: " ", text: "ctx" },
        { kind: "-", text: "old" },
        { kind: "+", text: "new" },
        { kind: "@", text: "" },
        { kind: "-", text: "x" },
        { kind: "+", text: "y" },
      ],
    },
  ]);
});

test("a chip's diff: every successful edit of its file in the turn, in order", () => {
  const blocks = [
    { type: "user", text: "old turn" },
    { type: "tool", action: "edit", status: "done", input: { file_path: "a.js", old_string: "0", new_string: "zero" } },
    { type: "user", text: "go" },
    { type: "tool", action: "edit", status: "done", input: { file_path: "a.js", old_string: "1", new_string: "one" } },
    { type: "assistant", text: "half" },
    {
      type: "tool_group",
      tools: [
        { type: "tool", action: "edit", status: "error", input: { file_path: "a.js", old_string: "2", new_string: "two" } },
        { type: "tool", action: "edit", status: "done", input: { file_path: "b.js", content: "b\n" } },
        { type: "tool", action: "edit", status: "done", input: { file_path: "a.js", old_string: "3", new_string: "three" } },
      ],
    },
    { type: "assistant", text: "done" },
    { type: "user", text: "next" },
  ];
  const tools = turnTools(blocks, 6);
  assert.equal(tools.length, 4);
  assert.deepEqual(
    fileDiff(tools, "a.js").map((l) => l.kind + l.text),
    ["-1", "+one", "@", "-3", "+three"]
  );
  assert.deepEqual(fileDiff(tools, "b.js"), [{ kind: "+", text: "b" }]);
  assert.deepEqual(fileDiff(tools, "c.js"), []);
});
