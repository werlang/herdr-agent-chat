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
globalThis.__maxStdout = 0;
export function exec(cmd, args = []) {
  globalThis.__execCalls++;
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      globalThis.__execStderr = (globalThis.__execStderr || "") + (stderr || "");
      const len = Buffer.byteLength(stdout || "");
      if (len > globalThis.__maxStdout) globalThis.__maxStdout = len;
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
  readJsonlRange,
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

test("followJsonl chunks large appends under maxBytes without skipping lines", async () => {
  const initial = '{"i":0}\n';
  const appended = Array.from({ length: 20 }, (_, i) => JSON.stringify({ i: i + 1, pad: "a".repeat(80) }));
  const path = await file(initial);
  const r = reader(Buffer.byteLength(initial), 1);
  await appendFile(path, appended.join("\n") + "\n");

  globalThis.__maxStdout = 0;
  const maxBytes = 350;
  const got = await followJsonl(r, path, Date.now(), maxBytes);
  assert.deepEqual(got, appended);
  assert.equal(r.lines, 21);
  assert.equal(r.offset, Buffer.byteLength(initial + appended.join("\n") + "\n"));
  // Header line is < 32 bytes, body is capped at maxBytes.
  assert.ok(globalThis.__maxStdout <= maxBytes + 64, `stdout ${globalThis.__maxStdout} exceeded cap`);
});

test("followJsonl skips a terminated oversized line and keeps reading after it", async () => {
  const initial = '{"i":0}\n';
  const huge = JSON.stringify({ i: 1, blob: "x".repeat(600) });
  const after = '{"i":2}';
  const path = await file(initial + huge + "\n" + after + "\n");
  const r = reader(Buffer.byteLength(initial), 1);

  const got = await followJsonl(r, path, Date.now(), 200);
  assert.deepEqual(got, [after]);
  assert.equal(r.offset, Buffer.byteLength(initial + huge + "\n" + after + "\n"));
});

test("followJsonl waits for an unterminated oversized line at EOF without advancing", async () => {
  const initial = '{"i":0}\n';
  const partialHuge = '{"i":1,"blob":"' + "x".repeat(400);
  const path = await file(initial + partialHuge);
  const startOffset = Buffer.byteLength(initial);
  const r = reader(startOffset, 1);

  const first = await followJsonl(r, path, Date.now(), 200);
  assert.deepEqual(first, []);
  assert.equal(r.offset, startOffset);

  // Once the oversized line finishes and another line follows, it skips the huge line and reads the next.
  await appendFile(path, '"}\n{"i":2}\n');
  const second = await followJsonl(r, path, Date.now(), 200);
  assert.deepEqual(second, ['{"i":2}']);
  assert.equal(r.offset, Buffer.byteLength(initial + partialHuge + '"}\n{"i":2}\n'));
});

test("readJsonlRange chunks large ranges under maxBytes and skips oversized lines", async () => {
  const records = [
    '{"i":1,"pad":"' + "a".repeat(60) + '"}',
    '{"i":2,"pad":"' + "b".repeat(60) + '"}',
    '{"i":3,"blob":"' + "x".repeat(500) + '"}',
    '{"i":4,"pad":"' + "c".repeat(60) + '"}',
    '{"i":5,"pad":"' + "d".repeat(60) + '"}',
  ];
  const path = await file(records.join("\n") + "\n");

  globalThis.__maxStdout = 0;
  const maxBytes = 200;
  const got = await readJsonlRange(path, 1, 5, null, maxBytes);
  assert.deepEqual(got, [records[0], records[1], records[3], records[4]]);
  assert.ok(globalThis.__maxStdout <= maxBytes + 32, `stdout ${globalThis.__maxStdout} exceeded cap`);
});

test("readJsonlTail caps its window at maxBytes and drops the cut first line", async () => {
  const records = Array.from({ length: 6 }, (_, i) => JSON.stringify({ i, pad: "z".repeat(90) }));
  const content = records.join("\n") + "\n";
  const path = await file(content);

  globalThis.__maxStdout = 0;
  const maxBytes = 320;
  const tail = await readJsonlTail(path, 10, null, 64, maxBytes);
  assert.equal(tail.totalLines, 6);
  assert.equal(tail.offset, Buffer.byteLength(content));
  assert.equal(tail.hasEarlier, true);
  assert.ok(tail.lines.length >= 2 && tail.lines.length < 6);
  assert.deepEqual(tail.lines, records.slice(-tail.lines.length));
  assert.equal(tail.startLine, 6 - tail.lines.length + 1);
  assert.ok(globalThis.__maxStdout <= maxBytes + 64, `stdout ${globalThis.__maxStdout} exceeded cap`);
});
