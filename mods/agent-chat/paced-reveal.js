// Paced reveal of a reply's new text. Transcripts arrive in whole blocks (a
// paragraph, a whole reply), so drawing them as they land makes the feed jump.
// The newest reply is instead revealed on a short clock, a few words per step:
// each step shows a share of what is still hidden, between REVEAL_MIN_CHARS
// and REVEAL_MAX_STEP_CHARS, so a block types out in about 1–2 s. A backlog
// longer than REVEAL_BACKLOG_CHARS first jumps to its last stretch: the reader
// is looking at the bottom, and typing more would only lag behind the agent.

/** Time between steps. */
export const REVEAL_STEP_MS = 60;

/** Each step shows 1/REVEAL_STEPS of the hidden text, within REVEAL_MIN_CHARS..REVEAL_MAX_STEP_CHARS. */
export const REVEAL_STEPS = 20;
export const REVEAL_MIN_CHARS = 6;
export const REVEAL_MAX_STEP_CHARS = 120;

/** Hidden text beyond this is shown at once; only the last stretch types out. */
export const REVEAL_BACKLOG_CHARS = 2400;

/** Text longer than this appears at once: re-parsing it every step costs more than pacing helps. */
export const REVEAL_MAX_CHARS = 24000;

/** A cut is moved to the end of its word when the word ends within this many characters. */
const WORD_SNAP = 24;

/**
 * The length to show after one more step.
 * @param {string} full the reply's whole text
 * @param {number} shown characters shown now
 * @returns {number} the next length, `full.length` when done
 */
export function nextRevealLength(full, shown) {
  const total = full.length;
  const remaining = total - shown;
  if (remaining <= 0) return total;
  const from = remaining > REVEAL_BACKLOG_CHARS ? total - REVEAL_BACKLOG_CHARS : shown;
  const step = Math.min(REVEAL_MAX_STEP_CHARS, Math.max(REVEAL_MIN_CHARS, Math.ceil((total - from) / REVEAL_STEPS)));
  let end = Math.min(total, from + step);
  if (end >= total) return total;
  // Finish the word being cut, so a step never shows half a word.
  const rest = full.slice(end, end + WORD_SNAP + 1);
  const space = rest.search(/\s/);
  if (space >= 0 && space <= WORD_SNAP) end += space;
  else if (total - end <= WORD_SNAP) end = total;
  // Never split a UTF-16 surrogate pair (an emoji).
  const code = full.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end++;
  return Math.min(total, end);
}

/**
 * Where a reveal of the newest reply starts, or null when it should simply be
 * drawn. A reply that grew continues from what is on screen, and so does one
 * that was rewritten (a screen re-wrapped, trailing space trimmed): the new
 * text is shown as far as the old one was, so nothing visible types again.
 * A reply that was not on screen at all starts from nothing; one already on
 * screen in full (moved by older turns loading above) is not revealed.
 * @param {{ekey: string, text: string}} next the newest reply, as received
 * @param {{ekey: string, full: string, shown: number}|null} reveal the reveal in progress
 * @param {Array<object>} onScreen the blocks currently drawn (a revealed copy has `revealFull`)
 * @returns {number|null}
 */
export function revealStart(next, reveal, onScreen = []) {
  const text = next?.text || "";
  if (!text || text.length > REVEAL_MAX_CHARS) return null;
  if (reveal && reveal.ekey === next.ekey && text.startsWith(reveal.full)) {
    return reveal.shown < text.length ? reveal.shown : null;
  }
  const fullOf = (b) => b.revealFull ?? b.text ?? "";
  if (onScreen.some((b) => b.type === "assistant" && fullOf(b) === text)) return null;
  const same = onScreen.find((b) => b.ekey === next.ekey && b.type === "assistant");
  if (!same) return 0;
  // `same.text` is what is visible: the cut text of a reply being revealed.
  const visible = (same.text ?? "").length;
  return visible < text.length ? visible : null;
}
