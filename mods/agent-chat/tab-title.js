/**
 * Tab names taken from the prompts sent in a chat. The names given are
 * remembered per tab, so a name the user typed is never replaced.
 */

/** Shared-storage key: `{ [tabId]: name }`, the last name the chat gave each tab. */
export const AUTO_TAB_NAMES_KEY = "agent-chat.autoTabNames";

const MAX_TITLE = 42;
const MAX_REMEMBERED = 200;

/**
 * A tab name for a prompt: its first line with words in it, shortened. Empty
 * for a bare slash command or a message that is only attachments.
 * @param {string} prompt
 * @returns {string}
 */
export function promptTitle(prompt) {
  const line = String(prompt || "")
    .replace(/\[(?:Image|File) #\d+\]/g, " ")
    .split(/\r?\n/)
    .map((text) => text.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!line || /^\/[\w:-]+$/.test(line) || /^<context\b/.test(line)) return "";
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1).trimEnd()}…` : line;
}

/**
 * Whether the chat may replace a tab's name: a default one, the one it gave
 * last, or one from before names were remembered (it matches a loaded prompt,
 * or was cut exactly the way `promptTitle` cuts).
 * @param {string} name
 * @param {{ remembered?: string, prompts?: string[] }} [known]
 * @returns {boolean}
 */
export function isAutoTabName(name, { remembered, prompts = [] } = {}) {
  const current = String(name || "").trim();
  if (!current || /^(?:Agent Chat|New tab|(?:tb)?\d+)$/.test(current)) return true;
  // Once a name is on record, any other name is the user's.
  if (remembered) return current === remembered;
  if (current.endsWith("…") && current.length >= MAX_TITLE - 1 && current.length <= MAX_TITLE) return true;
  return prompts.some((prompt) => promptTitle(prompt) === current);
}

/** The remembered names with this tab's added, oldest dropped past the limit. */
export function rememberTabName(names, tab, name) {
  const { [tab]: _old, ...rest } = names || {};
  return Object.fromEntries([...Object.entries(rest), [tab, name]].slice(-MAX_REMEMBERED));
}
