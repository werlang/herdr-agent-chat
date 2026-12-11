// The conversation's outline: every prompt the person sent, so a long session
// can be navigated by question instead of by scrolling.
import { stickyUserLabel } from "./transcript-blocks.js";

/** Longest label kept for one prompt; the row truncates further to fit. */
const LABEL_CHARS = 160;

/**
 * The prompts among the loaded blocks, oldest first.
 * @param {Array<object>} blocks the feed's blocks (annotated: long prompts carry `preview`)
 * @returns {Array<{block: object, label: string, number: number}>} `number` counts from the first loaded prompt (1-based)
 */
export function promptOutline(blocks = []) {
  const prompts = [];
  for (const block of blocks) {
    if (block?.type !== "user" || block.provisional) continue;
    const label = stickyUserLabel(block);
    if (!label) continue;
    prompts.push({
      block,
      label: label.length > LABEL_CHARS ? `${label.slice(0, LABEL_CHARS - 1).trimEnd()}…` : label,
      number: prompts.length + 1,
    });
  }
  return prompts;
}

/** How far down the viewport a prompt must reach to be the one being read. */
const READING_LINE = 0.3;

/**
 * The prompt whose part of the conversation is being read: the last prompt
 * that starts above a line 30% down the viewport. At the live tail it is the
 * newest prompt; a prompt before the built rows counts as above them. Above
 * every loaded prompt there is none: that turn's prompt is not loaded.
 * @param {Array<object>} visible the built rows
 * @param {{top: number, bottom: number}[]} rowBounds each row's position in the content
 * @param {{scrollY: number, viewportHeight: number, pinned: boolean, history?: Array<object>, windowStart?: number}} view
 * @returns {string|null} the prompt's `ekey`, null when none is loaded above
 */
export function currentPromptKey(visible, rowBounds, { scrollY, viewportHeight, pinned, history = [], windowStart = 0 }) {
  const isPrompt = (b) => b?.type === "user" && !b.provisional && stickyUserLabel(b);
  if (pinned) {
    for (let i = history.length - 1; i >= 0; i--) if (isPrompt(history[i])) return history[i].ekey;
  }
  const line = scrollY + Math.max(0, viewportHeight) * READING_LINE;
  let key = null;
  for (let i = 0; i < visible.length; i++) {
    if (rowBounds[i]?.top > line) break;
    if (isPrompt(visible[i])) key = visible[i].ekey;
  }
  if (key) return key;
  for (let i = Math.min(windowStart, history.length) - 1; i >= 0; i--) if (isPrompt(history[i])) return history[i].ekey;
  // Above every loaded prompt: the turn's own prompt is not loaded (yet).
  return null;
}
