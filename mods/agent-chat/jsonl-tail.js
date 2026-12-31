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
 * Maximum stdout bytes requested from a single `exec` call. Herdr caps `exec`
 * stdout at 8 MiB; staying at 4 MiB leaves headroom for headers and avoids
 * silent truncation when a turn writes megabytes of screenshots.
 */
export const MAX_EXEC_BYTES = 4 * 1024 * 1024;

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
 * @param {number} [maxBytes] maximum bytes per `exec` read (defaults to `MAX_EXEC_BYTES`)
 * @returns {Promise<{totalLines: number, startLine: number, hasEarlier: boolean, lines: string[], offset: number}|null>}
 */
export async function readJsonlTail(
  path,
  tailLines = INITIAL_TAIL_LINES,
  machine = null,
  windowBytes = TAIL_WINDOW_BYTES,
  maxBytes = MAX_EXEC_BYTES
) {
  const opts = machine ? { on: machine } : undefined;
  const cap = Math.max(1, Math.floor(maxBytes));
  const res = await exec(
    "sh",
    [
      "-c",
      '[ -f "$1" ] || exit 1; s=$(wc -c < "$1" | tr -d " "); ' +
        '[ "$s" -gt 0 ] || { echo "0 0 0"; exit 0; }; ' +
        'n=$(head -c "$s" "$1" | wc -l | tr -d " "); b=$3; m=$4; ' +
        '[ "$b" -gt "$m" ] && b=$m; ' +
        'win() { if [ "$b" -ge "$s" ]; then head -c "$s" "$1"; else tail -c +"$((s - b + 1))" "$1" | head -c "$b"; fi; }; ' +
        'while [ "$b" -lt "$s" ] && [ "$b" -lt "$m" ] && [ "$(win "$1" | wc -l | tr -d " ")" -le "$2" ]; do b=$((b * 4)); [ "$b" -gt "$m" ] && b=$m; done; ' +
        'if [ "$s" -gt 0 ] && [ -n "$(win "$1" | tail -c 1)" ]; then p=$(win "$1" | tail -n 1 | wc -c | tr -d " "); else p=0; fi; ' +
        // An unterminated last line is one of the lines `tail -n` counts.
        'if [ "$p" -gt 0 ]; then t=$(($2 + 1)); else t=$2; fi; ' +
        'printf "%s %s %s\\n" "$s" "$n" "$p"; ' +
        // If capped at maxBytes before reaching tailLines, drop the cut first line.
        'if [ "$b" -lt "$s" ] && [ "$(win "$1" | wc -l | tr -d " ")" -le "$2" ]; then win "$1" | tail -n +2; else win "$1" | tail -n "$t"; fi',
      "_",
      path,
      String(tailLines),
      String(windowBytes),
      String(cap),
    ],
    opts
  );
  if (res.code !== 0) return null;
  return parseTailOutput(res.stdout);
}

/**
 * Parses `readJsonlAppended`'s output: `size partial [chunkEnd]` on the first
 * line, then the bytes appended since the offset (up to `chunkEnd`).
 * @param {string} stdout
 * @param {number} offset the offset the read started from
 * @returns {{size: number, offset: number, lines: string[], truncated: boolean}|null} null without a header
 */
export function parseAppendedOutput(stdout, offset) {
  // No header at all is a failed read (a dropped SSH session), not a rewrite.
  if (!/^\d+ \d+/.test(stdout)) return null;
  const firstNl = stdout.indexOf("\n");
  const head = firstNl < 0 ? stdout : stdout.slice(0, firstNl);
  const parts = head
    .trim()
    .split(/\s+/)
    .map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  const [size, partial] = parts;
  const chunkEnd = parts.length >= 3 ? parts[2] : size;
  if ((size || 0) < offset) return { size: size || 0, offset, lines: [], truncated: true };
  if (size === offset || firstNl < 0) return { size, offset, lines: [], truncated: false };
  return {
    size,
    offset: Math.max(offset, (chunkEnd || 0) - (partial || 0)),
    lines: completeLines(stdout.slice(firstNl + 1)),
    truncated: false,
  };
}

/**
 * Reads complete lines appended after byte `offset`, capped at `maxBytes` per
 * call so output never hits Herdr's 8 MiB `exec` limit. A single complete line
 * longer than `maxBytes` is skipped by advancing past its newline.
 * @param {string} path
 * @param {number} offset byte position after the last complete line read
 * @param {string|null} [machine]
 * @param {number} [maxBytes]
 * @returns {Promise<{size: number, offset: number, lines: string[], truncated: boolean}|null>}
 *   `truncated` when the file is now shorter than `offset` (rewritten).
 */
export async function readJsonlAppended(path, offset, machine = null, maxBytes = MAX_EXEC_BYTES) {
  const opts = machine ? { on: machine } : undefined;
  const cap = Math.max(1, Math.floor(maxBytes));
  const res = await exec(
    "sh",
    [
      "-c",
      '[ -f "$1" ] || exit 1; s=$(wc -c < "$1" | tr -d " "); o=$2; m=$3; ' +
        'if [ "$s" -le "$o" ]; then printf "%s 0 %s\\n" "$s" "$s"; exit 0; fi; ' +
        'rem=$((s - o)); if [ "$rem" -gt "$m" ]; then take=$m; else take=$rem; fi; ' +
        'end=$((o + take)); ' +
        // The new bytes, up to the capped window. Re-read rather than kept in
        // a variable: `$(...)` would drop the trailing newline.
        'chunk() { tail -c +"$((o + 1))" "$1" | head -c "$take"; }; ' +
        'if [ -n "$(chunk "$1" | tail -c 1)" ]; then p=$(chunk "$1" | tail -n 1 | wc -c | tr -d " "); else p=0; fi; ' +
        'if [ "$p" -ge "$take" ] && [ "$take" -eq "$m" ]; then ' +
        '  skip=$(tail -c +"$((o + 1))" "$1" | head -n 1 | wc -c | tr -d " "); ' +
        '  if [ "$((o + skip))" -lt "$s" ] || [ -z "$(tail -c +"$((o + skip))" "$1" | head -c 1)" ]; then ' +
        '    printf "%s 0 %s\\n" "$s" "$((o + skip))"; exit 0; ' +
        '  fi; ' +
        '  printf "%s %s %s\\n" "$s" "$take" "$end"; exit 0; ' +
        'fi; ' +
        'printf "%s %s %s\\n" "$s" "$p" "$end"; chunk "$1"',
      "_",
      path,
      String(Math.max(0, Math.floor(offset))),
      String(cap),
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
 * appended after `offset` in bounded chunks so large deltas never hit Herdr's
 * 8 MiB `exec` limit. The reader also keeps the watch state: `watched` (a folder
 * watch covers the file), `changed` (the watch reported it since the last read)
 * and `readAt`. While a watch is live and quiet the file is not read at all,
 * except every `WATCHED_REREAD_MS`.
 * A rewritten file (shorter than the offset) calls `reader.reset()`, keeps
 * `reader.path` and yields no lines; the next poll reads it again from its tail.
 * @param {{offset: number, lines: number, startLine?: number, hasEarlier?: boolean, path?: string|null, watched?: boolean, changed?: boolean, readAt?: number, machine?: string|null, reset: () => void}} reader
 * @param {string} path
 * @param {number} [now]
 * @param {number} [maxBytes]
 * @returns {Promise<string[]|null>} null when the read failed
 */
export async function followJsonl(reader, path, now = Date.now(), maxBytes = MAX_EXEC_BYTES) {
  if (reader.lines === 0) {
    reader.changed = false;
    reader.readAt = now;
    const tail = await readJsonlTail(path, INITIAL_TAIL_LINES, reader.machine || null, TAIL_WINDOW_BYTES, maxBytes);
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
  const all = [];
  for (;;) {
    const prevOffset = reader.offset || 0;
    const next = await readJsonlAppended(path, prevOffset, reader.machine || null, maxBytes);
    if (!next) {
      reader.changed = true;
      return all.length ? all : null;
    }
    if (next.truncated) {
      // Same file, new content: start over from its tail, without locating it again.
      reader.reset();
      reader.path = path;
      return [];
    }
    reader.offset = next.offset;
    reader.lines += next.lines.length;
    if (next.lines.length) all.push(...next.lines);
    // Stop once EOF is reached, no progress was made (partial trailing line),
    // or the entire remaining file fit inside this single chunk.
    if (next.offset >= next.size || next.offset <= prevOffset || next.size - prevOffset <= maxBytes) break;
  }
  return all;
}

/**
 * Reads an inclusive 1-based line range `[fromLine, toLine]` from a JSONL file,
 * chunked under `maxBytes` per `exec` call so large ranges never exceed Herdr's
 * 8 MiB stdout cap. Single lines larger than `maxBytes` are skipped cleanly.
 * @param {string} path
 * @param {number} fromLine
 * @param {number} toLine
 * @param {string|null} [machine]
 * @param {number} [maxBytes]
 * @returns {Promise<string[]>}
 */
export async function readJsonlRange(path, fromLine, toLine, machine = null, maxBytes = MAX_EXEC_BYTES) {
  if (toLine < fromLine || fromLine < 1) return [];
  const opts = machine ? { on: machine } : undefined;
  const cap = Math.max(1, Math.floor(maxBytes));
  const out = [];
  let cur = fromLine;
  while (cur <= toLine) {
    const res = await exec(
      "sh",
      [
        "-c",
        'LC_ALL=C awk -v f="$2" -v t="$3" -v m="$4" \'' +
          'NR < f { next } ' +
          'NR > t { exit } ' +
          '{ len = length($0) + 1; ' +
          'if (len > m) { if (sent > 0) exit; last = NR; exit } ' +
          'if (sent > 0 && bytes + len > m) exit; ' +
          'print; bytes += len; sent++; last = NR } ' +
          'END { printf "%d\\n", last + 0 }\' "$1"',
        "_",
        path,
        String(cur),
        String(toLine),
        String(cap),
      ],
      opts
    );
    if (res.code !== 0 || !res.stdout) break;
    const lines = completeLines(res.stdout);
    if (!lines.length) break;
    const last = Number.parseInt(lines.pop(), 10) || 0;
    if (lines.length) out.push(...lines);
    if (last < cur) break;
    cur = last + 1;
  }
  return out;
}
