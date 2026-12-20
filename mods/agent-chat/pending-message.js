import { unwrapHc } from "./transcript-blocks.js";
import { unwrapHandoffPrompt } from "./portable-handoff.js";

/** User prompt text with any panel/handoff envelope removed. */
function cleanUserText(text) {
  const wrapped = unwrapHc(text);
  const inner = wrapped?.text ?? text;
  return unwrapHandoffPrompt(inner).prompt;
}

/**
 * Identifies a submitted prompt across the image markers and attachment
 * summaries emitted by the different terminal harnesses.
 */
export function submittedPrompt(text) {
  const wrapped = unwrapHc(text);
  let media = 0;
  let markers = 0;
  const body = cleanUserText(wrapped?.text ?? text)
    .replace(/\[Image #?\d+\]/gi, () => { markers++; return " "; })
    .replace(/🖼\uFE0F?\s+(\d+)\s+(?:images?|files?)\s*$/u, (_, count) => {
      media = Number(count);
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();
  return { body, media: Math.max(media, markers) };
}

/** Finds new user turns after the best overlap with the previously rendered history. */
export function newUserTurns(previous, current) {
  const old = previous.filter((block) => block.type === "user");
  const turns = current.filter((block) => block.type === "user");
  const prompts = (blocks) => blocks.map(({ text }) => cleanUserText(text));
  const before = prompts(old);
  const after = prompts(turns);
  let anchor = -1;
  let longest = 0;
  for (let i = 0; i < after.length; i++) {
    let overlap = 0;
    while (overlap < before.length && overlap <= i && before.at(-1 - overlap) === after[i - overlap]) {
      overlap++;
    }
    if (overlap > longest) {
      anchor = i;
      longest = overlap;
      if (overlap === before.length) break;
    }
  }
  return turns.slice(anchor + 1);
}

/**
 * The terminal identity a wrapped sender names, stripped of any machine
 * prefix or label suffix: `rpi5/t1ckr worker` and `t1ckr` are the same sender.
 * @param {unknown} sender raw `from` value (or an own terminal address)
 * @returns {string} bare terminal address, empty when there is none
 */
function senderIdentity(sender) {
  const first = String(sender || "").trim().split(/\s+/)[0] || "";
  return first.slice(first.lastIndexOf("/") + 1);
}

/**
 * Each newly recorded prompt acknowledges at most one pending send. A turn
 * wrapped by `hc send` only counts when its sender is missing (local `ppid:`
 * tag), a plain user turn, or one of `ownSenders` — the identities this panel
 * sends under (its target and host terminals), since `hc` tags a panel send
 * with that pane's terminal instead of the local `ppid:` fallback. A genuine
 * message from another terminal never confirms a send it did not make.
 * @param {Array<{expected: object|null}>} entries pending sends
 * @param {Array<object>} turns newly recorded user turns
 * @param {Array<string>} [ownSenders] terminal addresses this panel sends as
 * @returns {Array<object>} entries still awaiting their terminal turn
 */
export function acknowledgePendingMessages(entries, turns, ownSenders = []) {
  const own = new Set((ownSenders || []).map(senderIdentity).filter(Boolean));
  const remaining = [...entries];
  for (const turn of turns) {
    const sender = senderIdentity(turn.from ?? unwrapHc(turn.text)?.from);
    if (sender && !own.has(sender)) continue;
    const actual = submittedPrompt(turn.text);
    const index = remaining.findIndex(({ expected }) => samePrompt(expected, actual));
    if (index >= 0) remaining.splice(index, 1);
  }
  return remaining;
}

/**
 * Whether a recorded prompt is the one a pending send expects. Spacing is
 * ignored: harnesses rewrap, trim or join lines when they record a prompt.
 * @param {{body: string, media: number}|null} expected
 * @param {{body: string, media: number}} actual
 */
function samePrompt(expected, actual) {
  if (!expected || expected.media !== actual.media) return false;
  return expected.body === actual.body || expected.body.replace(/\s+/g, "") === actual.body.replace(/\s+/g, "");
}

/** The newest user turn of a feed, as submittedPrompt sees it, or null. */
function newestPrompt(blocks) {
  const turn = (blocks || []).findLast((block) => block.type === "user");
  return turn ? submittedPrompt(turn.text) : null;
}

/** How long a finished agent may leave a delivered send unrecorded. */
export const PENDING_SETTLE_MS = 5000;
/** How long a delivered send may wait for an agent that never starts working. */
export const PENDING_IDLE_LIMIT_MS = 30000;

/**
 * Marks a pending send as delivered to the terminal (`hc send` succeeded).
 * Remembers whether the feed's newest prompt already reads the same, so a
 * repeated prompt is not confirmed by the earlier copy.
 * @param {object} entry pending send
 * @param {Array<object>} blocks the feed at delivery
 * @param {number} now
 */
export function markPendingDelivered(entry, blocks, now) {
  if (!entry || entry.deliveredAt != null) return;
  entry.deliveredAt = now;
  const newest = newestPrompt(blocks);
  entry.tailMatchedAtSend = Boolean(newest && samePrompt(entry.expected, newest));
}

/**
 * Settles delivered sends the turn diff missed, so a provisional bubble never
 * outlives what the agent shows (a reload would drop it anyway):
 * - the feed's newest prompt is the expected one (and was not at delivery);
 * - the agent worked and is idle again for `PENDING_SETTLE_MS`: its turn is
 *   over, so the transcript is the truth, whether or not it recorded the send;
 * - the agent stayed idle for `PENDING_IDLE_LIMIT_MS` after delivery.
 * Sends not yet delivered, and agents waiting on a prompt (`blocked`), stay.
 * Mutates each entry's status bookkeeping.
 * @param {Array<object>} entries pending sends
 * @param {{blocks: Array<object>, status: string, now: number}} state
 * @returns {Array<object>} entries still pending
 */
export function settlePendingMessages(entries, { blocks, status, now }) {
  const newest = newestPrompt(blocks);
  return entries.filter((entry) => {
    if (entry.deliveredAt == null) return true;
    if (newest && !entry.tailMatchedAtSend && samePrompt(entry.expected, newest)) return false;
    if (status === "working") {
      entry.sawWorking = true;
      entry.idleSince = null;
      return true;
    }
    if (status !== "idle" && status !== "done") {
      entry.idleSince = null;
      return true;
    }
    entry.idleSince ??= now;
    if (now - entry.idleSince < PENDING_SETTLE_MS) return true;
    return !entry.sawWorking && now - entry.deliveredAt < PENDING_IDLE_LIMIT_MS;
  });
}

const RULE_LINE = /^[─━]{20,}\s*$/;
const PROMPT_LINE = /^[\s│┃]*[>❯›»]\s*(.*)$/;
const PASTED_MARKER = /\[Pasted(?:\s+(?:text|Content))?\b/i;

/** Extracts the visible text currently sitting inside the terminal's composer. */
export function composerText(screen) {
  const lines = String(screen || "").trimEnd().split("\n");
  const rules = lines.flatMap((line, i) => (RULE_LINE.test(line) ? [i] : []));
  if (rules.length >= 2) {
    return lines
      .slice(rules[rules.length - 2] + 1, rules[rules.length - 1])
      .map((line) => line.replace(/^[\s│┃]*[>❯›»]?\s?|[\s│┃]+$/g, ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
  const tail = lines.filter((line) => line.trim()).slice(-12);
  const promptLines = [];
  for (const line of tail) {
    const match = PROMPT_LINE.exec(line);
    if (match) promptLines.push(match[1]);
    else if (PASTED_MARKER.test(line)) promptLines.push(line);
  }
  return promptLines.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * True when a just-sent prompt (or its collapsed paste marker) is still
 * sitting unsubmitted inside the terminal's composer.
 */
export function draftStillInComposer(screen, sentText) {
  const composer = composerText(screen);
  if (!composer) return false;
  if (PASTED_MARKER.test(composer)) return true;
  const norm = String(sentText || "").replace(/\s+/g, " ").trim();
  if (!norm) return false;
  if (composer.includes(norm)) return true;
  if (norm.length >= 24) {
    const head = norm.slice(0, 24);
    const tail = norm.slice(-24);
    if (composer.includes(head) || composer.includes(tail)) return true;
  }
  return false;
}

/**
 * Presses Enter again if a long or multi-line paste was still being processed
 * by the terminal TUI when `hc send`'s Enter arrived.
 * @param {object} o
 * @param {string} o.text
 * @param {() => Promise<string|null>} o.read visible terminal screen
 * @param {(key: string) => Promise<any>} o.press sends one key
 * @param {(ms: number) => Promise<any>} o.wait
 * @param {() => boolean} [o.isPending] false once the turn is recorded
 * @param {() => boolean} [o.isChoice] true when a selection/approval menu is open
 * @returns {Promise<number>} number of follow-up Enter presses sent
 */
export async function ensureSubmitted({
  text,
  read,
  press,
  wait,
  isPending = () => true,
  isChoice = () => false,
}) {
  let retries = 0;
  await wait(350);
  for (let i = 0; i < 2; i++) {
    if (!isPending() || isChoice()) break;
    const screen = await read();
    if (!draftStillInComposer(screen, text)) break;
    await press("enter");
    retries++;
    await wait(450);
  }
  return retries;
}
