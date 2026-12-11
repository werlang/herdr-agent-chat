import { exec } from "herdr";

export const INITIAL_TAIL_LINES = 80;
export const EARLIER_BATCH_LINES = 120;

/**
 * A watched transcript is still read at least this often, in case the folder
 * watch misses an event or was reclaimed.
 */
export const WATCHED_REREAD_MS = 5000;

/** First window the initial read takes from the end of a transcript, in bytes. */
export const TAIL_WINDOW_BYTES = 65536;

/**
 * Splits output into complete lines, dropping the text after the last newline
 * (a record the agent is still writing).
 * @param {string} text
 * @returns {string[]}
 */
export function completeLines(text) {
  const end = text.lastIndexOf("\n");
  const complete = end >= 0 ? text.slice(0, end) : "";
  return complete ? complete.split("\n") : [];
}

/**
 * Parses `readJsonlTail`'s output: `size lines partial` on the first line,
 * then the tail.
 * @param {string} stdout
 */
export function parseTailOutput(stdout) {
  const firstNl = stdout.indexOf("\n");
  if (firstNl < 0) return { totalLines: 0, startLine: 1, hasEarlier: false, lines: [], offset: 0 };
  const [size, count, partial] = stdout
    .slice(0, firstNl)
    .trim()
    .split(/\s+/)
    .map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  const lines = completeLines(stdout.slice(firstNl + 1));
  const totalLines = count || 0;
  const startLine = Math.max(1, totalLines - lines.length + 1);
  return {
    totalLines,
    startLine,
    hasEarlier: startLine > 1,
    lines,
    offset: Math.max(0, (size || 0) - (partial || 0)),
  };
}

/**
 * Reads the line count and last `tailLines` complete lines of a JSONL file in
 * one process, both locally and over SSH. Everything is read from the same
 * first `size` bytes, so a record appended meanwhile is not counted twice, and
 * `offset` is the byte position right after the last complete line.
 * The lines come from a window at the end of those bytes, reached with a seek
 * (`tail -c +K` on the file) and grown 4× until it holds more than `tailLines`
 * newlines: `tail` on a pipe would read the whole file (seconds on a session
 * of hundreds of MB). Only the line count reads it all, with `wc -l`.
 * `$p`, the unterminated last line's byte length, is counted by the shell:
 * a JS string of a UTF-8 cut mid-character cannot be measured exactly.
 * @param {string} path
 * @param {number} [tailLines]
 * @param {string|null} [machine]
 * @param {number} [windowBytes] the first window (tests use a small one)
 * @returns {Promise<{totalLines: number, startLine: number, hasEarlier: boolean, lines: string[], offset: number}|null>}
 */
export async function readJsonlTail(path, tailLines = INITIAL_TAIL_LINES, machine = null, windowBytes = TAIL_WINDOW_BYTES) {
  const opts = machine ? { on: machine } : undefined;
  const res = await exec(
    "sh",
    [
      "-c",
      '[ -f "$1" ] || exit 1; s=$(wc -c < "$1" | tr -d " "); ' +
        '[ "$s" -gt 0 ] || { echo "0 0 0"; exit 0; }; ' +
        'n=$(head -c "$s" "$1" | wc -l | tr -d " "); b=$3; ' +
        'win() { if [ "$b" -ge "$s" ]; then head -c "$s" "$1"; else tail -c +"$((s - b + 1))" "$1" | head -c "$b"; fi; }; ' +
        'while [ "$b" -lt "$s" ] && [ "$(win "$1" | wc -l | tr -d " ")" -le "$2" ]; do b=$((b * 4)); done; ' +
        'if [ "$s" -gt 0 ] && [ -n "$(win "$1" | tail -c 1)" ]; then p=$(win "$1" | tail -n 1 | wc -c | tr -d " "); else p=0; fi; ' +
        // An unterminated last line is one of the lines `tail -n` counts.
        'if [ "$p" -gt 0 ]; then t=$(($2 + 1)); else t=$2; fi; ' +
        'printf "%s %s %s\\n" "$s" "$n" "$p"; win "$1" | tail -n "$t"',
      "_",
      path,
      String(tailLines),
      String(windowBytes),
    ],
    opts
  );
  if (res.code !== 0) return null;
  return parseTailOutput(res.stdout);
}

/**
 * Parses `readJsonlAppended`'s output: `size partial` on the first line, then
 * the bytes appended since the offset.
 * @param {string} stdout
 * @param {number} offset the offset the read started from
 * @returns {{size: number, offset: number, lines: string[], truncated: boolean}|null} null without a header
 */
export function parseAppendedOutput(stdout, offset) {
  // No header at all is a failed read (a dropped SSH session), not a rewrite.
  if (!/^\d+ \d+/.test(stdout)) return null;
  const firstNl = stdout.indexOf("\n");
  const head = firstNl < 0 ? stdout : stdout.slice(0, firstNl);
  const [size, partial] = head
    .trim()
    .split(/\s+/)
    .map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  if ((size || 0) < offset) return { size: size || 0, offset, lines: [], truncated: true };
  if (size === offset || firstNl < 0) return { size, offset, lines: [], truncated: false };
  return {
    size,
    offset: size - (partial || 0),
    lines: completeLines(stdout.slice(firstNl + 1)),
    truncated: false,
  };
}

/**
 * Reads the complete lines appended after byte `offset`. `tail -c` seeks
 * straight there, so a poll costs the same on a long session as on a short one
 * (`tail -n +N` had to count every line from the top).
 * @param {string} path
 * @param {number} offset byte position after the last complete line read
 * @param {string|null} [machine]
 * @returns {Promise<{size: number, offset: number, lines: string[], truncated: boolean}|null>}
 *   `truncated` when the file is now shorter than `offset` (rewritten).
 */
export async function readJsonlAppended(path, offset, machine = null) {
  const opts = machine ? { on: machine } : undefined;
  const res = await exec(
    "sh",
    [
      "-c",
      '[ -f "$1" ] || exit 1; s=$(wc -c < "$1" | tr -d " "); o=$2; ' +
        'if [ "$s" -le "$o" ]; then printf "%s 0\\n" "$s"; exit 0; fi; ' +
        // The new bytes, up to the size measured above. Re-read rather than
        // kept in a variable: `$(...)` would drop the trailing newline.
        'chunk() { tail -c +"$((o + 1))" "$1" | head -c "$((s - o))"; }; ' +
        'if [ -n "$(chunk "$1" | tail -c 1)" ]; then p=$(chunk "$1" | tail -n 1 | wc -c | tr -d " "); else p=0; fi; ' +
        'printf "%s %s\\n" "$s" "$p"; chunk "$1"',
      "_",
      path,
      String(Math.max(0, Math.floor(offset))),
    ],
    opts
  );
  if (res.code !== 0) return null;
  return parseAppendedOutput(res.stdout, offset);
}

/**
 * The lines a transcript reader should ingest on this poll. Shared by every
 * JSONL reader. The first read (`lines` is 0) takes the file's tail and sets
 * `lines`, `offset`, `startLine` and `hasEarlier`; later reads take what was
 * appended after `offset`. The reader also keeps the watch state: `watched` (a folder watch covers the file), `changed` (the
 * watch reported it since the last read) and `readAt`. While a watch is live
 * and quiet the file is not read at all, except every `WATCHED_REREAD_MS`.
 * A rewritten file (shorter than the offset) calls `reader.reset()`, keeps
 * `reader.path` and yields no lines; the next poll reads it again from its tail.
 * @param {{offset: number, lines: number, startLine?: number, hasEarlier?: boolean, path?: string|null, watched?: boolean, changed?: boolean, readAt?: number, machine?: string|null, reset: () => void}} reader
 * @param {string} path
 * @param {number} [now]
 * @returns {Promise<string[]|null>} null when the read failed
 */
export async function followJsonl(reader, path, now = Date.now()) {
  if (reader.lines === 0) {
    reader.changed = false;
    reader.readAt = now;
    const tail = await readJsonlTail(path, INITIAL_TAIL_LINES, reader.machine || null);
    if (!tail) {
      reader.changed = true;
      return null;
    }
    reader.lines = tail.totalLines;
    reader.offset = tail.offset;
    reader.startLine = tail.startLine;
    reader.hasEarlier = tail.hasEarlier;
    return tail.lines;
  }
  if (reader.watched && !reader.changed && now - (reader.readAt || 0) < WATCHED_REREAD_MS) return [];
  reader.changed = false;
  reader.readAt = now;
  const next = await readJsonlAppended(path, reader.offset || 0, reader.machine || null);
  if (!next) {
    reader.changed = true;
    return null;
  }
  if (next.truncated) {
    // Same file, new content: start over from its tail, without locating it again.
    reader.reset();
    reader.path = path;
    return [];
  }
  reader.offset = next.offset;
  reader.lines += next.lines.length;
  return next.lines;
}

/**
 * Reads an inclusive 1-based line range `[fromLine, toLine]` from a JSONL file.
 */
export async function readJsonlRange(path, fromLine, toLine, machine = null) {
  if (toLine < fromLine || fromLine < 1) return [];
  const opts = machine ? { on: machine } : undefined;
  const res = await exec("sed", ["-n", `${fromLine},${toLine}p`, path], opts);
  if (res.code !== 0 || !res.stdout) return [];
  return completeLines(res.stdout);
}
