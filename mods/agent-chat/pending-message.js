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
