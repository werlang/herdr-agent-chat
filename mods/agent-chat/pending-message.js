import { unwrapHc } from "./transcript-blocks.js";

/**
 * Identifies a submitted prompt across the image markers and attachment
 * summaries emitted by the different terminal harnesses.
 */
export function submittedPrompt(text) {
  const wrapped = unwrapHc(text);
  let media = 0;
  let markers = 0;
  const body = (wrapped?.text ?? text)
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
  const prompts = (blocks) => blocks.map(({ text }) => unwrapHc(text)?.text ?? text);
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

/** Each newly recorded prompt acknowledges at most one pending send. */
export function acknowledgePendingMessages(entries, turns) {
  const remaining = [...entries];
  for (const turn of turns) {
    if (turn.from || unwrapHc(turn.text)?.from) continue;
    const actual = submittedPrompt(turn.text);
    const index = remaining.findIndex(({ expected }) => expected && expected.media === actual.media && (
      expected.body === actual.body ||
      (expected.media > 0 && expected.body.replaceAll(" ", "") === actual.body.replaceAll(" ", ""))
    ));
    if (index >= 0) remaining.splice(index, 1);
  }
  return remaining;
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
