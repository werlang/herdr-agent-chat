import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `exec` really runs the shell scripts, so byte offsets are checked against
// real files, multi-byte text and half-written records included.
const HERDR_MOCK = `
import { execFile } from "node:child_process";
globalThis.__execCalls = 0;
export function exec(cmd, args = []) {
  globalThis.__execCalls++;
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      globalThis.__execStderr = (globalThis.__execStderr || "") + (stderr || "");
      resolve({ code: err ? 1 : 0, stdout: stdout || "" });
    });
  });
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") {
      return { url: "data:text/javascript," + encodeURIComponent(HERDR_MOCK), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  readJsonlTail,
  readJsonlAppended,
  followJsonl,
  parseAppendedOutput,
  WATCHED_REREAD_MS,
} = await import("../mods/agent-chat/jsonl-tail.js");

async function file(content) {
  const dir = await mkdtemp(join(tmpdir(), "jsonl-tail-"));
  const path = join(dir, "t.jsonl");
  await writeFile(path, content);
  return path;
}

/** A reader shaped like the transcript readers' own fields. */
function reader(offset, lines = 0) {
  return {
    offset,
    lines,
    path: null,
    machine: null,
    resets: 0,
    reset() {
      this.resets++;
      this.offset = 0;
      this.lines = 0;
      this.path = null;
    },
  };
}

test("readJsonlTail stops its offset before a half-written record", async () => {
  const path = await file('{"a":1}\n{"b":"é ü"}\n{"c":3}\n{"partial":"ç');
  const tail = await readJsonlTail(path, 2);
  // The half-written record does not take one of the two lines asked for.
  assert.deepEqual(tail.lines, ['{"b":"é ü"}', '{"c":3}']);
  assert.equal(tail.totalLines, 3);
  assert.equal(tail.startLine, 2);
  assert.equal(tail.hasEarlier, true);
  // 8 + 14 (é and ü are two bytes each) + 8.
  assert.equal(tail.offset, 30);
});

test("readJsonlTail of a file ending in a newline offsets to its end", async () => {
  const path = await file('{"a":1}\n{"b":2}\n');
  const tail = await readJsonlTail(path, 80);
  assert.deepEqual(tail.lines, ['{"a":1}', '{"b":2}']);
  assert.equal(tail.offset, 16);
  assert.equal(tail.hasEarlier, false);
});

test("readJsonlTail of a missing file fails", async () => {
  assert.equal(await readJsonlTail("/nonexistent/agent-chat.jsonl"), null);
});

test("readJsonlAppended returns only complete appended lines and resumes the partial one", async () => {
  const path = await file('{"a":1}\n');
  await appendFile(path, '{"b":"ação"}\n{"c":');
  const first = await readJsonlAppended(path, 8);
  assert.deepEqual(first.lines, ['{"b":"ação"}']);
  assert.equal(first.offset, 8 + Buffer.byteLength('{"b":"ação"}\n'));
  assert.equal(first.truncated, false);

  await appendFile(path, '3}\n');
  const second = await readJsonlAppended(path, first.offset);
  assert.deepEqual(second.lines, ['{"c":3}']);
  assert.equal(second.offset, second.size);
});

test("readJsonlAppended with nothing new reads no lines", async () => {
  const path = await file('{"a":1}\n');
  const next = await readJsonlAppended(path, 8);
  assert.deepEqual(next, { size: 8, offset: 8, lines: [], truncated: false });
});

test("readJsonlAppended reports a file shorter than the offset as truncated", async () => {
  const path = await file('{"a":1}\n');
  const next = await readJsonlAppended(path, 40);
  assert.equal(next.truncated, true);
  assert.deepEqual(next.lines, []);
});

test("parseAppendedOutput keeps the offset when only a partial record arrived", () => {
  const next = parseAppendedOutput('20 4\n{"x"', 16);
  assert.deepEqual(next, { size: 20, offset: 16, lines: [], truncated: false });
});

test("followJsonl advances the reader's offset and line count", async () => {
  const path = await file('{"a":1}\n{"b":2}\n');
  const r = reader(8, 1);
  assert.deepEqual(await followJsonl(r, path), ['{"b":2}']);
  assert.equal(r.offset, 16);
  assert.equal(r.lines, 2);
});

test("followJsonl skips the read while a quiet watch covers the file", async () => {
  const path = await file('{"a":1}\n{"b":2}\n');
  const r = reader(8, 1);
  r.watched = true;
  r.changed = false;
  r.readAt = 1000;
  const calls = globalThis.__execCalls;
  assert.deepEqual(await followJsonl(r, path, 1000 + WATCHED_REREAD_MS - 1), []);
  assert.equal(globalThis.__execCalls, calls);
  assert.equal(r.offset, 8);

  // A change event, or the periodic reread, reads it.
  r.changed = true;
  assert.deepEqual(await followJsonl(r, path, 1000 + 10), ['{"b":2}']);
  assert.equal(r.changed, false);
});

test("followJsonl rereads a quiet watched file after the reread interval", async () => {
  const path = await file('{"a":1}\n{"b":2}\n');
  const r = reader(8, 1);
  r.watched = true;
  r.changed = false;
  r.readAt = 1000;
  assert.deepEqual(await followJsonl(r, path, 1000 + WATCHED_REREAD_MS), ['{"b":2}']);
});

test("followJsonl resets a rewritten file but keeps its path", async () => {
  const path = await file('{"a":1}\n');
  const r = reader(400, 50);
  assert.deepEqual(await followJsonl(r, path), []);
  assert.equal(r.resets, 1);
  assert.equal(r.path, path);
  assert.equal(r.offset, 0);
});

test("followJsonl marks a failed read changed so the next poll retries", async () => {
  const r = reader(8, 1);
  r.watched = true;
  r.changed = true;
  assert.equal(await followJsonl(r, "/nonexistent/agent-chat.jsonl"), null);
  assert.equal(r.changed, true);
});

test("followJsonl's first read takes the tail and sets the reader's position", async () => {
  const path = await file('{"a":1}\n{"b":2}\n{"c":3}\n');
  const r = reader(0, 0);
  assert.deepEqual(await followJsonl(r, path), ['{"a":1}', '{"b":2}', '{"c":3}']);
  assert.equal(r.lines, 3);
  assert.equal(r.offset, 24);
  assert.equal(r.startLine, 1);
  assert.equal(r.hasEarlier, false);
  // The next read takes only what is appended: nothing is ingested twice.
  await appendFile(path, '{"d":4}\n');
  assert.deepEqual(await followJsonl(r, path), ['{"d":4}']);
  assert.deepEqual(await followJsonl(r, path), []);
});

test("readJsonlTail grows its window past records longer than the first window", async () => {
  const big = (n) => JSON.stringify({ n, pad: "x".repeat(40000) });
  const records = [0, 1, 2, 3, 4].map(big);
  const path = await file(records.join("\n") + "\n");
  const tail = await readJsonlTail(path, 3);
  assert.deepEqual(tail.lines, records.slice(2));
  assert.equal(tail.totalLines, 5);
  assert.equal(tail.startLine, 3);
});

test("an empty read is a failure, not a rewritten file", () => {
  assert.equal(parseAppendedOutput("", 10), null);
});


test("readJsonlTail's seeked window matches a whole read at every window size", async () => {
  // Records of uneven length, multi-byte text and a half-written last record:
  // windows from 1 byte up cut every kind of boundary.
  const records = Array.from({ length: 30 }, (_, i) => JSON.stringify({ i, t: "é".repeat((i * 7) % 23) + "x".repeat(i % 5) }));
  const content = records.join("\n") + '\n{"partial":"ç';
  const path = await file(content);
  const offset = Buffer.byteLength(records.join("\n") + "\n");
  for (const windowBytes of [1, 2, 3, 7, 16, 40, 100, 333, 1000, 100000]) {
    for (const n of [1, 4, 29, 40]) {
      const tail = await readJsonlTail(path, n, null, windowBytes);
      assert.deepEqual(tail.lines, records.slice(-n), `window ${windowBytes}, ${n} lines`);
      assert.equal(tail.totalLines, 30);
      assert.equal(tail.offset, offset, `window ${windowBytes}, ${n} lines`);
    }
  }
});

test("an empty transcript reads cleanly", async () => {
  globalThis.__execStderr = "";
  const tail = await readJsonlTail(await file(""), 5);
  assert.deepEqual(tail.lines, []);
  assert.equal(tail.totalLines, 0);
  assert.equal(tail.offset, 0);
  assert.equal(globalThis.__execStderr, "");
});
