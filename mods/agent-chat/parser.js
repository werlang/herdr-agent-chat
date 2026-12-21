// Parser for terminal conversation streams into structured chat turns.
import {
  classifyTool,
  summarizeToolGroup,
  toolGroupSummaryKind,
  liveThoughtLine,
} from "./transcript-blocks.js";

export {
  classifyTool,
  summarizeToolGroup,
  toolGroupSummaryKind,
  liveThoughtLine,
};

export function stripAnsi(str) {
  return (str ?? "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b\].*?(\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r/g, "");
}

/**
 * Cuts a side panel off the screen's rows. Claude Code can draw a second
 * column (file previews, diffs) right of a `│` divider at a fixed column; read
 * as one line, each row mixes the conversation with the panel. The divider is
 * the column, past the left margin, where the most rows hold `│`/`┃`; only
 * those rows are cut, so full-width rules and the composer below stay whole.
 * A box's right border is cut the same way, which only drops the border.
 * Row count and order are kept, so line indices stay valid.
 * @param {string[]} lines screen rows without ANSI codes
 * @returns {string[]}
 */
export function stripSidePanel(lines) {
  const counts = new Map();
  for (const line of lines) {
    for (let c = 20; c < line.length; c++) {
      const ch = line[c];
      if (ch === "│" || ch === "┃") counts.set(c, (counts.get(c) || 0) + 1);
    }
  }
  let col = -1;
  let best = 7;
  for (const [c, n] of counts) {
    if (n > best || (n === best && col >= 0 && c > col)) {
      col = c;
      best = n;
    }
  }
  if (col < 0) return lines;
  return lines.map((line) => (line[col] === "│" || line[col] === "┃" ? line.slice(0, col).trimEnd() : line));
}

/** Screen rows without ANSI codes or a side panel. */
function screenRows(text) {
  return stripSidePanel(stripAnsi(text).split("\n"));
}

/**
 * Reads an agent's current quota/usage-limit failure from the screen above its
 * idle composer (Antigravity or Codex). Other output below the error (such as a
 * permission dialog or a new prompt) makes it historical, even if the error is
 * still visible.
 */
/**
 * The last `count` lines of a screen, without ANSI codes. Callers only look at
 * the bottom of the screen, and a long scrollback must not cost every render.
 * @param {string} text
 * @param {number} count
 * @param {boolean} [nonblank=false] Skip blank rows when collecting the tail.
 * @returns {string[]}
 */
function tailLines(text, count, nonblank = false) {
  const lines = screenRows(text);
  if (!nonblank) return lines.slice(-count);
  const tail = [];
  for (let i = lines.length - 1; i >= 0 && tail.length < count; i--) {
    if (lines[i].trim() !== "") tail.push(lines[i]);
  }
  return tail.reverse();
}

/**
 * Trims whitespace and the given border characters from both ends in linear
 * time. A regex such as `/[\s│┃]+$/` retries from every position of a long
 * run of spaces (quadratic), which on a wide screen exceeded the render budget.
 * @param {string} line
 * @param {string} borders
 * @returns {string}
 */
function trimBorders(line, borders) {
  const strip = (ch) => ch.trim() === "" || borders.includes(ch);
  let start = 0;
  let end = line.length;
  while (start < end && strip(line[start])) start++;
  while (end > start && strip(line[end - 1])) end--;
  return line.slice(start, end);
}

/**
 * Whether the bottom of the screen shows a prompt that takes a key press
 * (a permission dialog, a numbered menu, a y/n question). Herdr also reports
 * `blocked` when an agent simply ends its turn with a question at an idle
 * composer; approval keys would be meaningless there.
 * @param {string} text terminal screen text
 * @returns {boolean}
 */
export function screenAwaitsChoice(text) {
  const tail = tailLines(text, 120, true)
    .map((line) => trimBorders(line, "│┃|"))
    .filter(Boolean)
    .slice(-25);
  return tail.some(
    (line) =>
      // Highlighted numbered option: "❯ 1. Yes", "› 2) No".
      /^[❯›>▶]\s*\d+[.)]\s+\S/.test(line) ||
      // Plain numbered answer options of a permission dialog.
      /^\d+[.)]\s+(?:Yes|No|Allow|Approve|Deny|Reject|Always)\b/i.test(line) ||
      // Short standalone choice lines: "Allow once", "> Deny".
      /^(?:[❯›>▶]\s*)?(?:Allow|Deny|Approve|Reject)\b.{0,40}$/i.test(line) ||
      /[([](?:y\/n|Y\/n|y\/N|yes\/no)[)\]]/.test(line)
  );
}

/**
 * Whether the bottom of the screen is an idle composer: a bare prompt marker
 * (`>`, `❯ Try "…"`, `› Ask Codex to do anything`) among the last lines, with
 * only inert chrome (rules, shortcut hints) below it.
 * @param {string} text terminal screen text
 * @returns {boolean}
 */
function screenShowsIdleComposer(text) {
  const tail = tailLines(text, 120, true)
    .map((line) => trimBorders(line, "│┃|"))
    .filter(Boolean)
    .slice(-6);
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (isIdleComposer(line)) return true;
    const rule = /^[─━╌┄╭╰╮╯-]{4,}$/.test(line);
    const shortcutHint = /^(?:\? for shortcuts\b|← for agents\b|tab agents · ctrl\+p commands$)/i.test(line);
    const claudeMode = /^[⏵›]+\s+[^·]+ mode on\b/i.test(line);
    const codexModel = /^(?:GPT|Codex)\S* .* · (?:~\/|\/)/i.test(line);
    if (!(rule || shortcutHint || claudeMode || codexModel)) return false;
  }
  return false;
}

/** Recognizes an empty prompt or its stock placeholder. */
function isIdleComposer(line) {
  return /^\s*[>❯›»](?:\s+(?:Try\s+".*"|Ask Codex to do anything))?\s*$/.test(line);
}

/**
 * Reads the selection menu at the bottom of the screen: a highlighted option
 * (`❯ No, exit`) with sibling options at the same indent, numbered or not.
 * Claude's folder-trust prompt has unnumbered options whose default is
 * "No, exit", so its choices must come from the screen, not guessed keys.
 * Antigravity marks its highlight with `>`; to tell a menu from an old user
 * turn (`> question` plus indented lines), at most a short footer may follow.
 * The heading is the dialog text after a trust heading or the last rule line.
 * @param {string} text terminal screen text
 * @param {{requireConfirmation?: boolean}} [settings] Require a keyboard hint when status is inconclusive.
 * @returns {{ title: string, body: string[], options: { label: string }[], selected: number, confirmed: boolean, start: number } | null}
 */
export function parseScreenChoice(text, { requireConfirmation = false } = {}) {
  // The menu sits in the last 40 lines; its heading at most 14 above that.
  const screen = screenRows(stripAnsi(text).trimEnd());
  const offset = Math.max(0, screen.length - 80);
  const lines = screen.slice(offset).map((line) => {
    const start = line.replace(/^\s*[│┃]\s?/, "").trimEnd();
    return /[│┃]$/.test(start) ? start.slice(0, -1).trimEnd() : start;
  });
  const indentOf = (line) => line.search(/\S/);
  const isRule = (line) => /^\s*[─━╌┄\-╭╰╮╯]{8,}\s*$/.test(line);
  const isConnector = (line) => /^\s*[└⎿├]/.test(line);
  const marker = /^(\s*)[❯›▶>]\s+(\S.*)$/;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    if (isIdleComposer(lines[i])) return null;
    const m = marker.exec(lines[i]);
    if (!m) continue;
    const col = lines[i].indexOf(m[2]);
    // Siblings sit at the label's column; deeper lines are descriptions.
    // A long option can also soft-wrap onto column 0 (indent < col).
    const isOption = (line) => !marker.test(line) && !isConnector(line) && indentOf(line) === col;
    const belongs = (line) =>
      line.trim() !== "" && !isRule(line) && !isConnector(line) && indentOf(line) >= col && !marker.test(line);
    const isSoftWrap = (idx) =>
      idx > 0 &&
      lines[idx].trim() !== "" &&
      !isRule(lines[idx]) &&
      !isConnector(lines[idx]) &&
      !marker.test(lines[idx]) &&
      indentOf(lines[idx]) < col &&
      lines[idx - 1].length >= 40;
    let first = i;
    while (first > 0) {
      if (belongs(lines[first - 1])) {
        first--;
        continue;
      }
      let u = first;
      while (u > 0 && isSoftWrap(u - 1)) u--;
      if (u < first && u > 0 && belongs(lines[u - 1])) {
        first = u - 1;
        continue;
      }
      break;
    }
    let last = i;
    while (last < lines.length - 1 && (belongs(lines[last + 1]) || isSoftWrap(last + 1))) last++;
    const options = [];
    let selected = -1;
    for (let k = first; k <= last; k++) {
      if (k === i) selected = options.length;
      else if (!isOption(lines[k])) continue;
      let label = (k === i ? m[2] : lines[k].trim()).replace(/^\d+[.)]\s+/, "").trim();
      while (k < last && isSoftWrap(k + 1)) {
        k++;
        label += ` ${lines[k].trim()}`;
      }
      if (label) options.push({ label });
    }
    if (options.length < 2) return null;
    const footer = lines.slice(last + 1).filter((line) => line.trim());
    if (footer.length > 4) return null;
    const confirmed = footer.some((line) =>
      /\benter\s+(?:to\s+)?(?:continue|confirm|select|submit|accept)\b/i.test(line) &&
      /(?:\besc\b|\bnavigate\b|[↑↓])/.test(line.toLowerCase())
    );
    if (requireConfirmation && !confirmed) return null;
    // A line that follows a long one is its soft wrap; others start a new row.
    let top = first;
    let dialogStart = first;
    while (top > 0 && first - top < 14 && !marker.test(lines[top - 1])) {
      if (isRule(lines[top - 1])) {
        dialogStart = top;
        break;
      }
      top--;
      if (/^\s*(?:Folder access|Accessing workspace:)\s*$/.test(lines[top])) {
        dialogStart = top;
        break;
      }
    }
    const head = [];
    let prevLong = false;
    for (let k = top; k < first; k++) {
      const line = lines[k].trim();
      if (!line) {
        prevLong = false;
        continue;
      }
      if (prevLong && head.length) head[head.length - 1] += ` ${line}`;
      else head.push(line);
      prevLong = line.length >= 70;
    }
    return { title: head[0] || "", body: head.slice(1, 5), options, selected, confirmed, start: offset + dialogStart };
  }
  return null;
}

/**
 * Resolves a reported `blocked` status against the live screen. Herdr also
 * reports `blocked` when an agent simply ends its turn with a question in
 * prose at an idle composer (Antigravity keeps a stale "Approve plan" note
 * there), but nothing on screen is asking for a key press in that case, so
 * the turn is done. A visible selection menu, a key-press prompt, or a
 * pending question tool in the transcript keeps the status blocked.
 * @param {string} status reported agent status
 * @param {string} text live terminal screen text
 * @param {boolean} [hasPendingQuestion] transcript holds an unanswered question tool
 * @returns {string} the status to show
 */
export function resolveReportedStatus(status, text, hasPendingQuestion = false) {
  if (status !== "blocked" || hasPendingQuestion) return status;
  return screenShowsIdleComposer(text) ? "done" : status;
}

export function terminalQuotaFailure(text) {
  const lines = screenRows(stripAnsi(text).trimEnd());
  return antigravityQuotaFailure(lines) || codexQuotaFailure(lines);
}

function antigravityQuotaFailure(lines) {
  const errorId = lines.findLastIndex((line) => /^\s*Error ID:\s*[\da-f-]+\s*$/i.test(line));
  if (errorId < 1) return null;
  const tail = lines.slice(errorId + 1).map((line) => line.trim()).filter(Boolean);
  if (!tail.includes(">") || !tail.every((line) => /^(?:>|[─━]{4,}|\? for shortcuts(?:\s.*)?)$/.test(line))) {
    return null;
  }
  const start = lines.slice(0, errorId).findLastIndex((line) => /^\s*⚠\s+(?:Individual|Third-party) quota reached\b/i.test(line));
  if (start < 0) return null;
  const message = lines.slice(start, errorId).map((line) => line.trim()).join(" ");
  const match = message.match(/^⚠\s+((?:Individual|Third-party) quota reached\.[^⚠>]*\bResets in [\dhms]+\.)$/i);
  return match ? { start, text: match[1] } : null;
}

function codexQuotaFailure(lines) {
  const start = lines.findLastIndex((line) => /^\s*■\s+You['’]ve hit your usage limit\b/i.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length) {
    const trimmed = lines[end].trim();
    if (!trimmed || /^[›>⚠]/.test(trimmed)) break;
    end++;
  }
  const tail = lines.slice(end).map((line) => line.trim()).filter(Boolean);
  const promptIdx = tail.findIndex((line) => /^[›>](?:\s+Ask Codex to do anything)?$/.test(line));
  if (promptIdx < 0) return null;
  const between = tail.slice(0, promptIdx);
  if (!between.every((line) => /^⚠\s+/.test(line))) return null;
  const footer = tail.slice(promptIdx + 1);
  if (footer.length > 3 || !footer.every((line) => /·|\? for shortcuts|for agents|^[─━]{4,}$/.test(line))) {
    return null;
  }
  const message = lines.slice(start, end).map((line) => line.trim()).join(" ").replace(/^■\s+/, "");
  return message ? { start, text: message } : null;
}

const SPINNERS = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷";
const SPINNER_REGEX = new RegExp(`^[${SPINNERS}]`);

/**
 * Strips startup banners (Antigravity ASCII logo, Claude box, etc.)
 * from the beginning of the lines array.
 */
function stripStartupBanners(lines) {
  let startIndex = 0;
  let inBanner = false;
  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    const line = lines[i].trim();
    if (
      /[▄▀█▌▐▛▜▙▟▝▘▗▖]/.test(line) ||
      /Antigravity CLI/i.test(line) ||
      /Welcome to Claude Code/i.test(line) ||
      // Copilot's full-width hero/promo boxes and its tab header line.
      /^Current\s+Sessions\s+Issues\s+Pull requests\s+Gists\b/.test(line) ||
      /^[╭╰╮╯├┤│┌┐└┘]/.test(line)
    ) {
      inBanner = true;
      startIndex = i + 1;
      continue;
    }
    if (inBanner && (/@/.test(line) || /^~?\//.test(line) || /^[─━\-_=]{4,}$/.test(line) || line === "")) {
      startIndex = i + 1;
      continue;
    }
    if (/^(?:>|❯|User:|Human:)/.test(line)) {
      startIndex = i;
      break;
    }
    if (inBanner) {
      break;
    }
  }
  return lines.slice(startIndex);
}

/**
 * Strips bottom composer chrome and status footer lines from the end of the lines array.
 */
function stripBottomChrome(lines) {
  let endIndex = lines.length;

  while (endIndex > 0) {
    const line = lines[endIndex - 1].trim();
    if (line === "") {
      endIndex--;
      continue;
    }
    if (/^[─━\-_=]{4,}$/.test(line)) {
      endIndex--;
      continue;
    }
    if (/^(?:>|❯)$/.test(line)) {
      endIndex--;
      continue;
    }
    // Claude Code's input placeholder ("❯ Try \"fix typecheck errors\""),
    // mode footer ("⏵⏵ auto mode on…") and effort hint ("◐ medium · /effort").
    if (
      /^(?:>|❯)\s+Try\s+".*"$/.test(line) ||
      /^[⏵⏸]{1,2}\s/.test(line) ||
      /·\s+\/effort$/.test(line)
    ) {
      endIndex--;
      continue;
    }
    if (
      /^(?:esc to cancel|ctrl\+c to cancel|\? for shortcuts|\[hc\]|└\s*Tip:)/i.test(line) ||
      /(?:esc to cancel|\? for shortcuts|\/artifact to review)/i.test(line) ||
      /^(?:Gemini|Claude|OpenCode|Codex)\s+[\w.\s·]+$/i.test(line) ||
      /^[a-z0-9][a-z0-9._-]+(?:\s+(?:low|medium|high|xhigh|extra high|max|ultra))?\s+·\s+\d+%\s+left\b/i.test(line) ||
      /^(?:tab\s+agents?|ctrl\+p\s+commands?|ctrl\+t\s+variants?)/i.test(line) ||
      /●\s+\[[\d:]+\]\s+hc\s+wait/i.test(line) ||
      /^[✔✓]\s*Update installed\b/i.test(line) ||
      /^⚠\s*\d+\s+warnings?\s*·/i.test(line) ||
      /←\s*for agents/i.test(line) ||
      /^›\s*Ask Codex to do anything/i.test(line) ||
      // Copilot's composer: ╻▄▄ / ┃ draft / ╹▀▀ box edges, the
      // "Interactive · … · /help show help … <model>" footer, and the
      // "Run on: This computer ctrl+e change environment" status line.
      /^[╻╹][▄▀_]+$/.test(line) ||
      /^┃(?:\s+\/\S.*)?$/.test(line) ||
      /·\s*\/help show help\b/.test(line) ||
      /ctrl\+e change environment/i.test(line) ||
      /^[A-Za-z0-9._-]+\s+(?:low|medium|high|xhigh|max|ultra)\s+·\s+~?\//i.test(line)
    ) {
      endIndex--;
      continue;
    }
    break;
  }

  return lines.slice(0, endIndex);
}

/**
 * Parses raw terminal text into structured chat blocks (user, thought, tool, assistant).
 * @param {string} rawText
 * @returns {Array<object>}
 */
export function parseConversation(rawText) {
  const clean = screenRows(rawText).join("\n");
  let rawLines = clean.split("\n");
  const choice = parseScreenChoice(clean, { requireConfirmation: true });
  if (choice) rawLines = rawLines.slice(0, choice.start);
  const quota = terminalQuotaFailure(clean);
  if (quota) rawLines = rawLines.slice(0, quota.start);

  rawLines = stripStartupBanners(rawLines);
  rawLines = stripBottomChrome(rawLines);

  const rawBlocks = [];
  let currentBlock = null;

  function pushCurrent() {
    if (!currentBlock) return;
    if (currentBlock.type === "user") {
      const text = currentBlock.lines.join("\n").trim();
      if (text) {
        rawBlocks.push({ type: "user", text });
      }
    } else if (currentBlock.type === "thought") {
      const header = currentBlock.header || "";
      const text = currentBlock.lines.join("\n").trim();
      rawBlocks.push({
        type: "thought",
        text: text || currentBlock.summary || header,
        header,
        duration: currentBlock.duration || null,
        summary: currentBlock.summary || null,
        status: currentBlock.status || "done",
      });
    } else if (currentBlock.type === "tool") {
      const title = currentBlock.title || "";
      const detail = currentBlock.lines.join("\n").trim();
      const classified = classifyTool("", {}, title);
      rawBlocks.push({
        type: "tool",
        title,
        detail,
        action: classified.action,
        changedFiles: classified.changedFiles,
        hasFailure: currentBlock.status === "error",
        status: currentBlock.status || "done",
      });
    } else if (currentBlock.type === "assistant") {
      const text = currentBlock.lines.join("\n").trim();
      if (text) {
        rawBlocks.push({ type: "assistant", text });
      }
    } else if (currentBlock.type === "notice") {
      if (currentBlock.text) {
        rawBlocks.push({ type: "notice", tone: currentBlock.tone || "info", text: currentBlock.text });
      }
    }
    currentBlock = null;
  }

  let inCodeFence = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();

    // Check code fences inside assistant
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      if (!currentBlock || currentBlock.type !== "assistant") {
        pushCurrent();
        currentBlock = { type: "assistant", lines: [line] };
      } else {
        currentBlock.lines.push(line);
      }
      continue;
    }

    if (inCodeFence) {
      if (currentBlock && currentBlock.type === "assistant") {
        currentBlock.lines.push(line);
      } else {
        pushCurrent();
        currentBlock = { type: "assistant", lines: [line] };
      }
      continue;
    }

    // Skip horizontal divider lines between turns
    if (/^[─━\-_=]{4,}$/.test(trimmed)) {
      pushCurrent();
      continue;
    }

    // Skip Copilot's input-box edge rows (╻▄▄▄ / ╹▀▀▀) wherever they land;
    // rendered as text they read as thick bars across the feed.
    if (/^[╻╹][▄▀_]+$/.test(trimmed) || /^[▄▀█▔]{4,}$/.test(trimmed)) {
      pushCurrent();
      continue;
    }

    // Skip Claude session feedback prompts
    if (/^How is Claude doing this session\b/i.test(trimmed) || /^1:\s*Bad\s+2:\s*Fine\b/i.test(trimmed)) {
      pushCurrent();
      continue;
    }

    // User turn detection
    const userMatch = trimmed.match(/^(?:>|❯|›|User:|Human:)\s*(.*)$/);
    if (userMatch) {
      pushCurrent();
      currentBlock = { type: "user", lines: userMatch[1] ? [userMatch[1]] : [] };
      continue;
    }

    // If currently accumulating a user turn and line is indented continuation
    if (currentBlock && currentBlock.type === "user") {
      if (/^\s{2,}\S/.test(line)) {
        currentBlock.lines.push(trimmed);
        continue;
      } else if (trimmed === "") {
        pushCurrent();
        continue;
      } else {
        pushCurrent();
      }
    }

    // Skip Claude turn-timer footers ("✻ Worked for 53s · done 3:28 PM")
    if (/^[✻∴]\s*(?:Worked|Cogitated|Churned|Baked|Cooked|Brewed)\s+for\s+/i.test(trimmed)) {
      pushCurrent();
      continue;
    }

    // Harness warnings and errors (never render as assistant prose)
    const warnMatch = trimmed.match(/^(?:⚠|Warning:|WARN\b)\s*(.+)$/);
    if (warnMatch) {
      pushCurrent();
      rawBlocks.push({ type: "notice", tone: "warning", text: warnMatch[1].trim() });
      continue;
    }
    const errMatch = trimmed.match(/^(?:✖|✗|Error:|ERROR\b)\s*(.+)$/);
    if (errMatch) {
      pushCurrent();
      rawBlocks.push({ type: "notice", tone: "error", text: errMatch[1].trim() });
      continue;
    }
    const bgMatch = trimmed.match(/^●\s+(Background command\s+.+)$/);
    if (bgMatch) {
      pushCurrent();
      rawBlocks.push({ type: "notice", tone: "info", text: bgMatch[1].trim() });
      continue;
    }

    // Thought blocks
    const thoughtMatch = trimmed.match(/^(?:[▸○]|✻|∴)\s*(?:Thought\s+(?:for\s+)?|Thinking\b)(.*)$/i);
    if (thoughtMatch) {
      pushCurrent();
      const rest = thoughtMatch[1].trim();
      let duration = null;
      let summary = null;
      const durMatch = rest.match(/^([^()]+?)(?:\s*\((.+)\))?$/);
      if (durMatch) {
        duration = durMatch[1].trim() || null;
        summary = durMatch[2] ? durMatch[2].trim() : null;
      }
      currentBlock = {
        type: "thought",
        header: trimmed,
        duration,
        summary,
        status: /Thinking/i.test(trimmed) ? "running" : "done",
        lines: [],
      };
      continue;
    }

    // Tool executions
    const isSpinner = SPINNER_REGEX.test(trimmed);
    const isBulletTool = /^[●○•…]\s*(Ran|Running|Explored|Read|Edited|Updated|Created|Write|Bash|Searched|Called|\d+\s+more\s+actions)\b/i.test(trimmed);
    const isParenTool = /^[●○•]\s+[A-Za-z_][A-Za-z0-9_.:-]*\(/.test(trimmed);

    if (isSpinner || isBulletTool || isParenTool) {
      pushCurrent();
      const isRunning = isSpinner || /Running/i.test(trimmed);
      let cleanTitle = trimmed
        .replace(/^[●○•…\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]+/, "")
        .replace(/\(ctrl\+o to expand\)/i, "")
        .trim();
      currentBlock = {
        type: "tool",
        title: cleanTitle || trimmed,
        status: isRunning ? "running" : "done",
        lines: [],
      };
      continue;
    }

    // Tool detail or wrapped title lines
    if (currentBlock && currentBlock.type === "tool") {
      const openParens = (currentBlock.title.match(/\(/g) || []).length;
      const closeParens = (currentBlock.title.match(/\)/g) || []).length;
      if (openParens > closeParens && trimmed && !/^[>❯●○▸✻∴─━]/.test(trimmed)) {
        currentBlock.title = `${currentBlock.title} ${trimmed}`.replace(/\(ctrl\+o to expand\)/i, "").trim();
        continue;
      }
      if (/^\s*(?:[⎿└]|\s{2,})/.test(line)) {
        currentBlock.lines.push(trimmed);
        continue;
      }
    }

    // Thought detail lines
    if (currentBlock && currentBlock.type === "thought") {
      if (/^\s{2,}/.test(line)) {
        currentBlock.lines.push(trimmed);
        continue;
      }
    }

    // Assistant response lines (strip Claude's leading ● marker on prose, convert •/◦ bullets to markdown)
    const normalizedLine = line
      .replace(/^(\s*)●\s+/, "$1")
      .replace(/^(\s*)[•◦]\s+/, "$1- ");
    if (!currentBlock || currentBlock.type !== "assistant") {
      pushCurrent();
      currentBlock = { type: "assistant", lines: [normalizedLine] };
    } else {
      currentBlock.lines.push(normalizedLine);
    }
  }

  pushCurrent();

  // Consolidate consecutive assistant blocks
  const consolidated = [];
  for (const block of rawBlocks) {
    const prev = consolidated[consolidated.length - 1];
    if (prev && prev.type === "assistant" && block.type === "assistant") {
      prev.text += "\n\n" + block.text;
    } else {
      consolidated.push(block);
    }
  }

  // Group consecutive tool blocks into tool groups and attach changedFiles to assistant
  const finalBlocks = [];
  let currentToolGroup = null;
  let lastChangedFiles = [];

  const flushGroup = () => {
    if (!currentToolGroup) return;
    if (currentToolGroup.length === 1) {
      const single = currentToolGroup[0];
      // A failed edit changed nothing.
      if (single.changedFiles?.length > 0 && !single.hasFailure) {
        lastChangedFiles.push(...single.changedFiles);
      }
      finalBlocks.push(single);
    } else {
      const summaryInfo = summarizeToolGroup(currentToolGroup);
      if (summaryInfo.changedFiles?.length > 0) {
        lastChangedFiles.push(...summaryInfo.changedFiles);
      }
      finalBlocks.push({
        type: "tool_group",
        tools: currentToolGroup,
        summary: summaryInfo.summary,
        summaryKind: summaryInfo.summaryKind,
        hasFailure: summaryInfo.hasFailure,
        changedFiles: summaryInfo.changedFiles,
        status: currentToolGroup.some((t) => t.status === "running") ? "running" : "done",
        count: currentToolGroup.length,
      });
    }
    currentToolGroup = null;
  };

  for (const block of consolidated) {
    if (block.type === "tool") {
      if (!currentToolGroup) {
        currentToolGroup = [block];
      } else {
        currentToolGroup.push(block);
      }
    } else {
      flushGroup();
      const b = { ...block };
      if (b.type === "assistant" && lastChangedFiles.length > 0) {
        b.changedFiles = [...new Set(lastChangedFiles)];
        lastChangedFiles = [];
      } else if (b.type === "user") {
        lastChangedFiles = [];
      }
      finalBlocks.push(b);
    }
  }

  flushGroup();

  if (quota) finalBlocks.push({ type: "notice", tone: "error", text: quota.text });
  return finalBlocks;
}

/**
 * Splices newly parsed screen blocks onto cached history, replacing from the
 * last matching user turn or appending if no match is found.
 * @param {Array<object>} cached
 * @param {Array<object>} parsed
 * @returns {Array<object>}
 */
export function spliceHistory(cached, parsed) {
  if (!cached || cached.length === 0) return parsed;
  const firstUserIdx = parsed.findIndex((b) => b.type === "user");
  const firstUser = firstUserIdx >= 0 ? parsed[firstUserIdx] : null;
  let at = -1;
  if (firstUser) {
    for (let i = cached.length - 1; i >= 0; i--) {
      const b = cached[i];
      if (
        b.type === "user" &&
        (b.text === firstUser.text ||
          b.text.startsWith(firstUser.text.slice(0, 30)) ||
          firstUser.text.startsWith(b.text.slice(0, 30)))
      ) {
        at = i;
        break;
      }
    }
  }
  if (at >= 0) {
    return cached.slice(0, at).concat(parsed.slice(firstUserIdx));
  }
  return cached.concat(parsed);
}
