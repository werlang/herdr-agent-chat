// Lines added and removed per file by edit tools, read from their inputs, so a
// reply can say "Edited 3 files +42 −7" the way a code review summary does.
// Every harness records edits differently; each shape below is one of them.

/**
 * @typedef {{file: string, added: number, removed: number}} FileChange
 */

function lines(text) {
  if (typeof text !== "string" || text === "") return [];
  const split = text.split("\n");
  // A trailing newline ends the last line; it does not start another.
  if (split[split.length - 1] === "") split.pop();
  return split;
}

/**
 * @typedef {{kind: "+"|"-"|" "|"@", text: string}} DiffLine
 * A line of a diff: added, removed, kept (context), or `@` between hunks.
 * @typedef {{file: string, lines: DiffLine[]}} FileDiff
 */

/** Line pairs above which the middle of an edit is not aligned line by line. */
const LCS_MAX_CELLS = 250000;

/**
 * A line diff of `before` → `after`: the lines both start and end with are
 * kept, and the middle is aligned by longest common subsequence (all removed
 * then all added when it is too large to align).
 * @param {string} before
 * @param {string} after
 * @returns {DiffLine[]}
 */
export function lineDiff(before, after) {
  const a = lines(before);
  const b = lines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const out = a.slice(0, head).map((text) => ({ kind: " ", text }));
  if (midA.length * midB.length > LCS_MAX_CELLS) {
    for (const text of midA) out.push({ kind: "-", text });
    for (const text of midB) out.push({ kind: "+", text });
  } else {
    // lcs[i][j]: the common subsequence length of midA[i..] and midB[j..].
    const n = midA.length;
    const m = midB.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push({ kind: " ", text: midA[i++] });
        j++;
      } else if (j >= m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) {
        out.push({ kind: "-", text: midA[i++] });
      } else {
        out.push({ kind: "+", text: midB[j++] });
      }
    }
  }
  for (const text of a.slice(a.length - tail)) out.push({ kind: " ", text });
  return out;
}

/**
 * Lines removed from `before` and added in `after`, as `lineDiff` aligns them.
 * @param {string} before
 * @param {string} after
 * @returns {{added: number, removed: number}}
 */
export function lineDelta(before, after) {
  return countLines(lineDiff(before, after));
}

/** @param {DiffLine[]} diffLines */
function countLines(diffLines) {
  let added = 0;
  let removed = 0;
  for (const line of diffLines) {
    if (line.kind === "+") added++;
    else if (line.kind === "-") removed++;
  }
  return { added, removed };
}

/** A unified-diff header's file: `a/`/`b/` and a `diff -u` timestamp removed. */
function headerFile(rest) {
  const name = rest.split("\t")[0].trim();
  return name === "/dev/null" ? null : name.replace(/^[ab]\//, "");
}

/**
 * Per-file lines of a unified diff or an `apply_patch` envelope
 * (`*** Update File: path`). A unified diff's header is a `--- old` line
 * followed by a `+++ new` line; anywhere else a line starting with `-` or `+`
 * is content, even `--- a SQL comment` or a Markdown `---` rule. An envelope
 * has no such headers at all. A deleted file (`+++ /dev/null`) counts under
 * its old name.
 * @param {string} patch
 * @param {string} [fallbackFile] the file when the diff names none
 * @returns {FileDiff[]}
 */
export function patchDiffs(patch, fallbackFile = "") {
  const byFile = new Map();
  let file = fallbackFile;
  const entry = () => {
    if (!file) return null;
    if (!byFile.has(file)) byFile.set(file, { file, lines: [] });
    return byFile.get(file);
  };
  const all = lines(patch);
  const envelope = all.some((line) => /^\*\*\* Begin Patch/.test(line));
  // Lines left in the current unified-diff hunk, from its `@@ -a,b +c,d @@`:
  // inside a hunk, `--- x` then `+++ y` is a removed and an added line.
  let oldLeft = 0;
  let newLeft = 0;
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      separate(entry());
      continue;
    }
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (inHunk) {
      if (line.startsWith("-")) oldLeft--;
      else if (line.startsWith("+")) newLeft--;
      else if (!line.startsWith("\\")) {
        oldLeft--;
        newLeft--;
      }
    }
    const named = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line);
    if (named) {
      file = named[1].trim();
      entry();
      continue;
    }
    if (line.startsWith("@@")) {
      separate(entry());
      continue;
    }
    if (line.startsWith("***")) continue;
    if (!envelope && !inHunk && line.startsWith("--- ") && all[i + 1]?.startsWith("+++ ")) {
      file = headerFile(all[i + 1].slice(4)) || headerFile(line.slice(4)) || file;
      entry();
      i++;
      continue;
    }
    const kind = line[0] === "+" || line[0] === "-" ? line[0] : (inHunk || envelope) && (line === "" || line[0] === " ") ? " " : null;
    if (kind) entry()?.lines.push({ kind, text: line.slice(1) });
  }
  return [...byFile.values()];
}

/** Marks a new hunk, unless it is the file's first. @param {FileDiff|null} diff */
function separate(diff) {
  if (diff && diff.lines.length > 0 && diff.lines[diff.lines.length - 1].kind !== "@") diff.lines.push({ kind: "@", text: "" });
}

/**
 * Per-file counts from a unified diff or an `apply_patch` envelope (patchDiffs).
 * @param {string} patch
 * @param {string} [fallbackFile]
 * @returns {FileChange[]}
 */
export function patchChanges(patch, fallbackFile = "") {
  return patchDiffs(patch, fallbackFile).map((d) => ({ file: d.file, ...countLines(d.lines) }));
}

function str(...values) {
  return values.find((v) => typeof v === "string");
}

/**
 * What one tool call changed, per file, as diff lines. Empty when the input
 * does not say (an edit whose text was not recorded).
 * @param {object} tool a tool block (`input`, `changedFiles`)
 * @returns {FileDiff[]}
 */
export function toolDiffs(tool) {
  const input = tool?.input && typeof tool.input === "object" ? tool.input : {};
  const file =
    str(input.file_path, input.filePath, input.path, input.Path, input.TargetFile, input.target_file, input.notebook_path) ||
    tool?.changedFiles?.[0] ||
    "";
  const whole = (text, kind) => lines(text).map((t) => ({ kind, text: t }));

  // Codex: `FileChange` items (codexFileChanges), one entry per file: a diff,
  // or the whole content of a file it added or deleted.
  if (Array.isArray(input.changes)) {
    const out = [];
    for (const change of input.changes) {
      if (!change?.path) continue;
      if (typeof change.diff === "string") {
        // The diff is about this path, whatever its header calls it ("b/x.js").
        const parts = patchDiffs(change.diff, change.path);
        const joined = [];
        for (const part of parts) {
          if (joined.length && part.lines.length) joined.push({ kind: "@", text: "" });
          joined.push(...part.lines);
        }
        out.push({ file: change.path, lines: joined });
      } else if (typeof change.content === "string") {
        out.push({ file: change.path, lines: whole(change.content, change.type === "delete" ? "-" : "+") });
      }
    }
    if (out.length) return out;
  }
  const patch = str(input.patch, input.diff, typeof input.input === "string" && /^\*\*\* Begin Patch/m.test(input.input) ? input.input : undefined);
  if (patch) return patchDiffs(patch, file);
  if (!file) return [];

  // Claude Code MultiEdit; OpenCode's and Antigravity's multi-chunk edits.
  const chunks = Array.isArray(input.edits) ? input.edits : Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : null;
  if (chunks) {
    const out = [];
    for (const chunk of chunks) {
      if (out.length) out.push({ kind: "@", text: "" });
      out.push(
        ...lineDiff(
          str(chunk?.old_string, chunk?.oldString, chunk?.TargetContent) || "",
          str(chunk?.new_string, chunk?.newString, chunk?.ReplacementContent) || ""
        )
      );
    }
    return [{ file, lines: out }];
  }

  const before = str(input.old_string, input.oldString, input.TargetContent);
  const after = str(input.new_string, input.newString, input.ReplacementContent);
  if (before !== undefined || after !== undefined) return [{ file, lines: lineDiff(before || "", after || "") }];

  // A whole-file write: every line is new (what it replaced is not recorded).
  const content = str(input.content, input.CodeContent, input.contents);
  if (content !== undefined) return [{ file, lines: whole(content, "+") }];
  return [];
}

/**
 * What one tool call changed, per file (toolDiffs, counted).
 * @param {object} tool
 * @returns {FileChange[]}
 */
export function toolChanges(tool) {
  return merge(toolDiffs(tool).map((d) => ({ file: d.file, ...countLines(d.lines) })));
}

/** Whether a tool block is an edit that went through. */
function succeededEdit(tool) {
  return tool?.action === "edit" && !tool.hasFailure && tool.status !== "error" && tool.status !== "failed";
}

/**
 * Everything a run of tool calls did to one file, in order, with `@` between
 * the edits: what a changed-file chip opens.
 * @param {Array<object>} tools
 * @param {string} file as the change summary names it
 * @returns {DiffLine[]}
 */
export function fileDiff(tools, file) {
  const out = [];
  for (const tool of tools) {
    if (!succeededEdit(tool)) continue;
    for (const diff of toolDiffs(tool)) {
      if (diff.file !== file || diff.lines.length === 0) continue;
      if (out.length) out.push({ kind: "@", text: "" });
      out.push(...diff.lines);
    }
  }
  return out;
}

/**
 * Adds up changes to the same file, keeping first-seen order.
 * @param {FileChange[]} changes
 * @returns {FileChange[]}
 */
export function merge(changes) {
  const byFile = new Map();
  for (const c of changes) {
    const prev = byFile.get(c.file);
    if (prev) {
      prev.added += c.added;
      prev.removed += c.removed;
    } else {
      byFile.set(c.file, { file: c.file, added: c.added, removed: c.removed });
    }
  }
  return [...byFile.values()];
}

/**
 * What a run of tool calls changed, per file. Failed calls changed nothing.
 * Files an edit named without counts still appear, at +0 −0, so the list
 * matches the changed-file chips.
 * @param {Array<object>} tools
 * @returns {FileChange[]}
 */
export function summarizeChanges(tools = []) {
  const all = [];
  for (const tool of tools) {
    if (!succeededEdit(tool)) continue;
    const counted = toolChanges(tool);
    all.push(...counted);
    const seen = new Set(counted.map((c) => c.file));
    for (const file of tool.changedFiles || []) {
      if (!seen.has(file)) all.push({ file, added: 0, removed: 0 });
    }
  }
  return merge(all);
}

/**
 * Totals across files.
 * @param {FileChange[]} changes
 * @returns {{files: number, added: number, removed: number}}
 */
export function changeTotals(changes = []) {
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    added += c.added;
    removed += c.removed;
  }
  return { files: changes.length, added, removed };
}

/**
 * The tool calls of the turn around `blocks[index]`: every tool row and tool
 * section between the prompt before it and the prompt after it.
 * @param {Array<object>} blocks feed blocks
 * @param {number} index
 * @returns {Array<object>}
 */
export function turnTools(blocks, index) {
  if (index < 0 || index >= blocks.length) return [];
  let start = index;
  while (start > 0 && blocks[start - 1]?.type !== "user") start--;
  let end = index;
  while (end < blocks.length - 1 && blocks[end + 1]?.type !== "user") end++;
  const tools = [];
  for (const block of blocks.slice(start, end + 1)) {
    if (block?.type === "tool") tools.push(block);
    else if (block?.type === "tool_group") tools.push(...(block.tools || []));
  }
  return tools;
}
