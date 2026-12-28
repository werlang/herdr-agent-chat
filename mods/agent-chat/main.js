// Native Chat UI for AI agent terminals in Herdr.
//
// Layout follows the familiar assistant-chat pattern: one centered reading
// column, the person's turns as rounded bubbles on the right, the agent's
// replies as plain full-width Markdown, collapsed "thinking" and tool lines,
// and a rounded composer pinned to the bottom.
//
// The feed is a reversed scroll container: rows are drawn newest-first inside
// a `flex_col_reverse`, so GPUI starts at the bottom and keeps the newest turn
// visible without any programmatic scrolling. When the person scrolls up, the
// feed freezes its window (new turns do not move their view), and older turns
// load a page at a time. Only a bounded window of rows is built, so a long
// session does not cost a full transcript render on every poll.
import { View, div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  TextareaState,
  Textarea,
  TextView,
  Slider,
  SliderState,
  SliderTrack,
  SliderIndicator,
  SliderThumb,
  Scrollbar,
} from "gpui-base";
import {
  hc,
  exec,
  nextCommand,
  writeTextFile,
  run,
  props,
  theme,
  settings,
  terminals,
  agents,
  panes,
  focused,
  spaces,
  knownAgents,
  pickFiles,
  placement,
  layout,
  window,
  fonts,
  checking,
  shared,
  setShared,
  notify,
  appHome,
  readTextFile,
  watchFolder,
} from "herdr";
import {
  parseConversation,
  terminalQuotaFailure,
  screenAwaitsChoice,
  parseScreenChoice,
  resolveReportedStatus,
  spliceHistory,
  toolGroupSummaryKind,
  summarizeToolGroup,
  classifyTool,
} from "./parser.js";
import {
  annotateRows,
  contentHash,
  liveThoughtLine,
  terminalMachine,
  terminalLocalAddress,
  groupAntigravityModels,
  parseAntigravityModel,
  computeFeedLayout,
  rescaleRowOffsets,
  stickyUserForViewport,
  stickyUserLabel,
  parseClaudeModelsResponse,
  parseCodexModelsResponse,
  parseAntigravityModelsOutput,
  parseMarkdownBlocks,
  resolveInternalFileLink,
  prependEarlierBlocks,
  preserveScrollOnResize,
  applyPrependAnchor,
  matchesModelQuery,
  parseScreenModel,
  needsInitialEarlierLoad,
} from "./transcript-blocks.js";
import { isLayoutBlockShown, resolvePaneVisibility } from "./pane-visibility.js";
import { clockFor } from "./working-clock.js";
import { demoBlocks } from "./demo-blocks.js";
import { pickBodyFont } from "./body-font.js";
import { promoteQueuedMessage } from "./steer.js";
import { sendWhenSettled } from "./settled-send.js";
import {
  CLIPBOARD_SCRIPT, attachmentMarker, attachmentsIn, deliverMessage, nextAttachmentNumber, removeAttachmentMarker,
} from "./composer-attachments.js";
import { restoreQueuedText, snapshotQueuedAttachments } from "./queued-message.js";
import {
  acknowledgePendingMessages,
  ensureSubmitted,
  markPendingDelivered,
  newUserTurns,
  settlePendingMessages,
  submittedPrompt,
} from "./pending-message.js";
import { ClaudeTranscript } from "./claude-transcript.js";
import { OpenCodeTranscript } from "./opencode-transcript.js";
import { CodexTranscript } from "./codex-transcript.js";
import { applyCodexModel, CODEX_MODEL_DISCOVERY, codexAppServerVersion, codexModelEffort, codexScreenModel, codexSupportsInlineModel } from "./codex-model-picker.js";
import { resolveOpenCodeModel } from "./opencode-data.js";
import { attachOpenCodeSession, openCodeModelRef } from "./opencode-attach.js";
import { runSessionCommand, sessionCommands } from "./session-commands.js";
import { effortIndexFromSlider, resolveEffortIndex, sliderValueForEffort } from "./model-control.js";
import { AntigravityTranscript } from "./antigravity-transcript.js";
import { CopilotTranscript } from "./copilot-transcript.js";
import {
  applyCopilotModel,
  COPILOT_MODEL_DISCOVERY,
  copilotModelId,
  parseCopilotModelsResponse,
} from "./copilot-models.js";
import { nextRevealLength, revealStart, REVEAL_STEP_MS } from "./paced-reveal.js";
import { currentPromptKey, promptOutline } from "./prompt-outline.js";
import { remapByEkey, renameRows, shiftedEkeys } from "./frozen-keys.js";
import { changeTotals, fileDiff, turnTools } from "./change-stats.js";
import { agentReference } from "./agent-reference.js";
import { startHandoff } from "./handoff.js";
import {
  readCatalogCache,
  refreshCatalog,
  groupCatalogForPicker,
  readLastSelection,
  writeLastSelection,
  readRecentSelections,
  recentCatalogEntries,
  resolveInitialSelection,
} from "./unified-catalog.js";
import {
  createConversation,
  promoteTerminalConversation,
  appendGeneration,
  composeConversationBlocks,
  saveConversation,
  loadConversation,
  listConversations,
  findConversationByTerminal,
} from "./conversation-store.js";
import { getHarness, normalizeHarnessId } from "./harness-registry.js";
import { unwrapHandoffPrompt } from "./portable-handoff.js";
import {
  activeGeneration as activeGenerationOf,
  cancelPendingSwitch,
  pendingSwitchReady,
  resolveSpaceFolder,
  routePrompt,
  selectionFromEntry,
} from "./harness-router.js";
import {
  ownerAlive,
  ownerKey,
  ownerLabels,
  planTerminalGc,
  runTerminalGc,
  terminalsToClose,
} from "./terminal-gc.js";

/** Width of the reading column, in px. */
const COLUMN = 760;

/** The right-click menu's width and rough height, for placing it inside a row. */
const CONTEXT_MENU_WIDTH = 280;
const CONTEXT_MENU_HEIGHT = 107;

/** Turns kept in the initial batch, and added per lazy-load batch. */
const FEED_WINDOW = 8;
const FEED_PAGE = 8;

/** Clearance kept above a prompt jumped to from the sticky pill, so the pill never covers its bubble. */
const STICKY_USER_MARGIN = 44;

/** Blank space before the first message, below the history control when present. */
const FEED_TOP_PADDING = 12;
const LOAD_EARLIER_ROW = "chat-load-earlier-row";

/** Earlier batches auto-loaded on first read just to fill one screen. */
const INITIAL_EARLIER_LOADS = 6;
/** Earlier batches auto-loaded on first read while no user prompt is loaded yet (a giant single turn can run to hundreds of transcript rows). */
const INITIAL_USERLESS_LOADS = 40;
/** Earlier batches one search reads at most while looking for the prompt above a scrolled view. */
const PROMPT_SEARCH_LOADS = 40;
/** Transcript records one search batch reads (OpenCode: messages, 60). */
const PROMPT_SEARCH_BATCH_LINES = 400;
/** Searches in a row that may come back without a prompt before the chat stops looking. */
const PROMPT_SEARCH_TRIES = 3;

/** Show the model search input when more than this many models are available. */
const MODEL_SEARCH_THRESHOLD = 6;

/**
 * Installs app-wide keybindings for AgentChat once per process.
 * @param {any} cx
 */
function ensureAgentChatKeyBindings(cx) {
  if (globalThis.__agentChatKeyBindingsInstalled === true) return;
  try {
    cx.bind_keys([
      { keystroke: "pageup", action: "agent-chat.page-up", context: "AgentChat" },
      { keystroke: "pagedown", action: "agent-chat.page-down", context: "AgentChat" },
      { keystroke: "home", action: "agent-chat.scroll-top", context: "AgentChat" },
      { keystroke: "end", action: "agent-chat.scroll-bottom", context: "AgentChat" },
    ]);
    globalThis.__agentChatKeyBindingsInstalled = true;
  } catch (_e) {}
}

/**
 * Returns human-readable label for an effort ID.
 * @param {string|null} id
 * @returns {string|null}
 */
function effortLabel(id) {
  if (!id) return null;
  const low = String(id).toLowerCase();
  if (low === "xhigh") return "xHigh";
  if (low === "ultra") return "Ultra";
  return low[0].toUpperCase() + low.slice(1);
}

/** Display label for a discovered Claude model id. */
function claudeModelLabel(id, discovered = []) {
  if (!id) return null;
  // A concrete id ("claude-opus-5-5") names its own version; the catalogue's
  // "default" alias resolves to the same id, so matching it would show
  // "Default (recommended)" for a session explicitly set to Opus.
  const family = id.match(/^claude-([a-z]+)-(\d+)-(\d+)/i);
  if (family) return `${family[1][0].toUpperCase()}${family[1].slice(1)} ${family[2]}.${family[3]}`;
  return findClaudeModel(id, discovered)?.label || id;
}

/**
 * Finds the catalogue entry for a Claude model id or alias. An exact alias
 * wins, then a concrete entry resolving to that model, and only then the
 * `default` alias, which resolves to the same model as one of the others.
 * @param {string|null} id
 * @param {Array<{id: string, resolvedModel?: string}>} discovered
 */
function findClaudeModel(id, discovered = []) {
  if (!id) return null;
  const list = discovered || [];
  const resolves = (m) => m.resolvedModel === id || id.startsWith(m.resolvedModel || m.id);
  return (
    list.find((m) => m.id === id) ||
    list.find((m) => m.id !== "default" && resolves(m)) ||
    list.find(resolves) ||
    null
  );
}

/** "deepseek-v4.1-flash" → "Deepseek V4.1 Flash", for before the catalogue loads. */
function prettyModel(id) {
  if (!id) return null;
  return id
    .split(/[-_/]/)
    .filter(Boolean)
    .map((w) => (/^v?\d/.test(w) ? w.toUpperCase().replace(/^V/, "V") : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
}

/**
 * Returns the final path segment of a file path.
 * @param {string} path
 * @returns {string}
 */
function basename(path) {
  return typeof path === "string" ? path.split("/").pop() || path : "";
}

/**
 * Returns a human-readable agent name without duplicating the terminal ID.
 * @param {any} agent
 * @param {string|null} terminal
 * @returns {string}
 */
function agentDisplayName(agent, terminal) {
  const title = (agent?.title || "").trim();
  if (title && title !== terminal) return title;
  return agent?.program?.name || title || "Agent";
}

/**
 * Renders rising effort bars: one per level, from low (1) to max (5).
 * @param {string|null} effortId
 * @param {any} t
 * @param {boolean} [highlightMax=false]
 * @returns {any}
 */
function renderEffortGlyph(effortId, t, highlightMax = false) {
  const id = (effortId || "").toLowerCase();
  const count = { minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultra: 5 }[id] || 0;

  const heights = [3, 5, 7, 9, 11];
  return h_flex()
    .flex_none()
    .items_end()
    .gap(2)
    .h(12)
    .children(
      heights.map((h, i) =>
        div()
          .w(2)
          .h(h)
          .rounded(1)
          .bg(
            i < count
              ? t.accent
              : withAlpha(t.dim, "40")
          )
      )
    );
}

/**
 * Returns the SVG icon path corresponding to a semantic tool action.
 * @param {string} action
 * @returns {string}
 */
function toolActionIcon(action) {
  switch (action) {
    case "read":
      return "mods/agent-chat/icons/eye.svg";
    case "list":
      return "mods/agent-chat/icons/folder.svg";
    case "agent":
      return "mods/agent-chat/icons/bot.svg";
    case "plan":
      return "mods/agent-chat/icons/list-checks.svg";
    case "edit":
      return "mods/agent-chat/icons/square-pen.svg";
    case "command":
      return "mods/agent-chat/icons/terminal.svg";
    case "code-search":
      return "mods/agent-chat/icons/search.svg";
    case "search":
      return "mods/agent-chat/icons/globe.svg";
    case "reasoning":
    case "thought":
      return "mods/agent-chat/icons/brain.svg";
    case "other":
    case "mixed":
    default:
      return "mods/agent-chat/icons/wrench.svg";
  }
}

/**
 * Which agent a terminal runs, as its own report names it ("claude-code",
 * "opencode", …). A freshly started agent has not reported yet (`app` is
 * null until its first status), so the program it runs stands in for it;
 * otherwise a new Claude session would be read off its welcome screen.
 * @param {any} agent an `agents()` entry
 * @returns {string|null}
 */
function agentApp(agent) {
  if (agent?.app) return agent.app;
  const key = agent?.program?.key;
  return { claude: "claude-code", opencode: "opencode", antigravity: "antigravity", agy: "antigravity", codex: "codex" }[key] || key || null;
}

/**
 * The `agents()` entry for a terminal. A headless agent (started with
 * `hc run`, a sub-agent with no pane of its own) is not in `agents()`, so its
 * `terminals()` row stands in, shaped the same where the chat reads it.
 * @param {string|null} address
 * @returns {any|null}
 */
function findAgent(address) {
  if (!address) return null;
  const agent = agents().find((a) => a.address === address);
  if (agent) return agent;
  const term = terminals().find((t) => t.address === address);
  // Only agents: a plain shell reports no status and is not an agent program.
  if (!term || (!term.report?.app && !term.program?.agent && !term.status)) return null;
  return {
    address,
    app: term.report?.app || term.agent || null,
    program: term.program,
    status: term.status || "idle",
    title: term.name || term.program?.name || address,
  };
}

function resolveTerminal() {
  const p = props();
  if (p?.terminal) return p.terminal;
  const f = focused();
  if (f?.agent) return f.agent;
  if (f?.terminal) {
    const isLive = terminals().some((t) => t.address === f.terminal && t.state === "live");
    if (isLive) return f.terminal;
  }
  const s = spaces().find((sp) => sp.active);
  if (s) {
    const tabIds = new Set((s.tabs ?? []).map((t) => t.id));
    const agentInSpace = agents().find((a) => tabIds.has(a.tab));
    if (agentInSpace) return agentInSpace.address;
    const paneInSpace = panes().find((pn) => tabIds.has(pn.tab) && pn.terminal);
    if (paneInSpace?.terminal) return paneInSpace.terminal;
  }
  return agents()[0]?.address ?? terminals().find((t) => t.state === "live")?.address ?? null;
}

function iconFor(program, size, color) {
  if (!program?.icon) return svg("mods/agent-chat/icons/chat.svg").size(size).text_color(color);
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function withAlpha(color, alphaHex) {
  if (!color || typeof color !== "string") return color;
  if (color.startsWith("#")) {
    const base = color.length >= 7 ? color.slice(0, 7) : color;
    return base + alphaHex;
  }
  return color;
}

/**
 * The files a reply's summary lists, with their line counts, as one string.
 * @param {object} b
 * @returns {string}
 */
function changesKey(b) {
  if (!b.changedFiles?.length && !b.changes?.length) return "";
  return (
    (b.changedFiles || []).join(",") +
    "|" +
    (b.changes || []).map((c) => `${c.file}+${c.added}-${c.removed}`).join(",")
  );
}

/**
 * Whether two blocks at the same `ekey` draw the same content. Transcript
 * readers reuse the underlying strings for unchanged turns, so most checks are
 * reference comparisons and a stream only hashes the row that grew.
 * @param {object} a previous block
 * @param {object} b current block
 * @returns {boolean}
 */
function sameBlockContent(a, b) {
  if (a.type !== b.type) return false;
  if (b.type === "seam") {
    return (
      a.fromHarness === b.fromHarness &&
      a.fromModel === b.fromModel &&
      a.toHarness === b.toHarness &&
      a.toModel === b.toModel &&
      a.fromTerminal === b.fromTerminal &&
      a.handoffPath === b.handoffPath &&
      a.digestPreview === b.digestPreview
    );
  }
  if (b.type === "tool_group") {
    if (a.tools.length !== b.tools.length) return false;
    for (let i = 0; i < b.tools.length; i++) {
      const x = a.tools[i];
      const y = b.tools[i];
      if (
        x.title !== y.title ||
        x.status !== y.status ||
        x.action !== y.action ||
        x.detail !== y.detail ||
        x.hasFailure !== y.hasFailure
      ) {
        return false;
      }
      const xf = x.changedFiles || [];
      const yf = y.changedFiles || [];
      if (xf.length !== yf.length || xf.some((file, i) => file !== yf[i])) return false;
    }
    const at = a.thoughts || [];
    const bt = b.thoughts || [];
    if (at.length !== bt.length) return false;
    for (let i = 0; i < bt.length; i++) {
      if (at[i].text !== bt[i].text || at[i].status !== bt[i].status) return false;
    }
    return a.summary === b.summary && a.summaryKind === b.summaryKind;
  }
  return (
    a.text === b.text &&
    a.title === b.title &&
    a.action === b.action &&
    a.detail === b.detail &&
    a.status === b.status &&
    a.duration === b.duration &&
    changesKey(a) === changesKey(b)
  );
}

/**
 * Gives every block two identities, computed once per update (never in render):
 * - `ekey`: `type#ordinal`, stable while a block streams; holds expand state.
 * - `key`:  `ekey:contentHash`, changes when the content does, so a row whose
 *   text grew is rebuilt instead of reusing stale content.
 * A block whose content is unchanged keeps its previous key, so a streaming
 * reply does not re-hash the whole transcript once a second.
 * @param {Array<object>} blocks
 * @param {Array<object>} [previous] the blocks currently on screen
 */
function assignKeys(blocks, previous) {
  const previousByEkey = new Map();
  if (previous) {
    for (const b of previous) if (b.ekey) previousByEkey.set(b.ekey, b);
  }
  const ordinals = new Map();
  for (const b of blocks) {
    const n = (ordinals.get(b.type) || 0) + 1;
    ordinals.set(b.type, n);
    b.ekey = `${b.type}#${n}`;
    const old = previousByEkey.get(b.ekey);
    if (old?.key && sameBlockContent(old, b)) {
      b.key = old.key;
      continue;
    }
    const body =
      b.type === "seam"
        ? `seam|${b.id ?? ""}|${b.fromHarness ?? ""}|${b.fromModel ?? ""}|${b.toHarness ?? ""}|${b.toModel ?? ""}|${b.fromTerminal ?? ""}|${b.handoffPath ?? ""}|${b.digestPreview ?? ""}`
        : b.type === "tool_group"
          ? b.tools.map((x) => `${x.title}|${x.status}|${x.action ?? ""}|${x.detail ?? ""}`).join("\n") +
            `|${b.summary ?? ""}|${b.summaryKind ?? ""}|` +
            (b.thoughts || []).map((x) => `${x.status}|${x.text}`).join("\n")
          : `${b.text ?? ""}|${b.title ?? ""}|${b.action ?? ""}|${b.detail ?? ""}|${b.status ?? ""}|${b.duration ?? ""}|${changesKey(b)}`;
    b.key = `${b.ekey}:${contentHash(body)}`;
  }
  return blocks;
}

/**
 * Deep-copies blocks for the frozen reading window. Transcript readers reuse
 * block objects between polls, so the frozen view must not alias them.
 * @param {Array<object>} blocks
 * @returns {Array<object>}
 */
function cloneBlocks(blocks) {
  return blocks.map((b) => JSON.parse(JSON.stringify(b)));
}

/**
 * Runs an hc command and throws if it exits non-zero.
 * @param {string[]} args
 * @returns {Promise<any>}
 */
async function hcOrThrow(args) {
  const res = await hc(args);
  const stderr = res?.stderr || "";
  if (res.code !== 0) {
    throw new Error(stderr.trim() || `hc ${args[0]} exited ${res.code}`);
  }
  return res;
}

/** Prose font with real bold and italic faces; looked up once. See body-font.js. */
let bodyFontName;
function bodyFont() {
  if (bodyFontName === undefined) {
    try {
      bodyFontName = pickBodyFont(fonts());
    } catch (_e) {
      bodyFontName = null;
    }
  }
  return bodyFontName;
}

/**
 * The "Working · <step> · 1m 12s" line, drawn at the bottom of the feed.
 * @param {any} t theme
 * @param {string} label
 * @param {boolean} spinning
 */
const WORKING_GLYPHS = ["◐", "◓", "◑", "◒"];

function workingBar(t, label, spinning, frame = 0) {
  return h_flex()
    .w_full()
    .justify_center()
    .child(
      v_flex()
        .w_full()
        .max_w(COLUMN)
        .px(24)
        .child(
          div()
            .id("working-timeline-row")
            .w_full()
            .py(8)
            .border_b(1)
            .border_color(withAlpha(t.border, "60"))
            .child(
              h_flex()
                .items_center()
                .gap(8)
                .child(
                  spinning
                    ? div()
                        .w(12)
                        .text_size(12)
                        .text_color(t.working)
                        .child(WORKING_GLYPHS[frame % WORKING_GLYPHS.length])
                    : svg("mods/agent-chat/icons/refresh.svg")
                        .size(12)
                        .text_color(t.working)
                )
                .child(div().text_size(13).text_color(t.dim).child(label))
            )
        )
    );
}

/**
 * The working line as its own retained view. Its once-a-second timer redraws
 * only this line (no `.spin(900)` 10-FPS GPU loop), never the feed or the
 * composer. Once the agent stops or the chat is hidden (the chat keeps
 * `clock.active` current) it draws one last time to stop, then does nothing.
 */
class WorkingLine extends View {
  init(p, cx) {
    this.clock = clockFor(p?.id);
    this.frame = 0;
    cx.timer.every(1000, (cx) => {
      if (!window()?.visible) return;
      if (this.clock.needsRedraw()) {
        if (this.clock.active) this.frame = (this.frame + 1) % WORKING_GLYPHS.length;
        cx.notify();
      }
    });
  }

  render() {
    return workingBar(theme(), this.clock.label(Date.now()), this.clock.active, this.frame);
  }
}

/** Standalone agent-chat pane IDs already claimed by a live view instance. */
const claimedStandalonePanes = new Set();

/** Live chat views, so the terminal GC spares what they show. */
const openChats = new Set();
const TERMINAL_GC_INTERVAL_MS = 30_000;
/** One pass at a time across every open chat; the first waits a full interval. */
let lastTerminalGc = Date.now();
let terminalGcRunning = false;
/** What the previous pass would have ended: a layout still loading can hide a pane once. */
let terminalGcSuspects = new Set();
/** How long a closing chat waits for its pane to go; Herdr allows `close()` 250 ms. */
const CLOSE_CONFIRM_MS = 180;

/** Herdr's current panes, spaces and terminals, for the terminal GC. */
const gcWorld = () => ({ panes: panes(), spaces: spaces(), terminals: terminals() });

/** This install's id, so chats on another computer keep their own terminals. */
function installId() {
  let id = shared("agent-chat.installId");
  if (typeof id !== "string" || !id) {
    id = `app-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    setShared("agent-chat.installId", id);
  }
  return id;
}

/** Published chats whose pane still exists, including ones not drawn since a reload. */
function publishedChats(world) {
  return Object.entries(shared("agent-chat.activeTerminals") || {})
    .filter(([pane, entry]) => entry && ownerAlive(`pane:${pane}`, world))
    .map(([, entry]) => entry);
}

export default class AgentChat extends View {
  init(_props, cx) {
    const p = props();
    this._clockId = `working-${Math.random().toString(36).slice(2)}`;
    this.workingClock = clockFor(this._clockId);
    this.workingLine = cx.new(WorkingLine, { id: this._clockId });
    this.demo = p?.demo ? String(p.demo) : null;
    // Without a target terminal (explicit or found by follow-focused), open
    // as a harness-agnostic conversation that spawns only on the first prompt.
    const wantsFollow = !this.demo && p?.followFocused !== false && p?.agnostic !== true;
    const explicitTerminal = !this.demo ? p?.terminal || null : null;
    const followedTerminal = wantsFollow ? resolveTerminal() : null;
    this.agnostic = !this.demo && !explicitTerminal && !followedTerminal;
    this.terminal = explicitTerminal || followedTerminal;
    this.followFocused = Boolean(followedTerminal) && !explicitTerminal;
    this.hostTerminal = p?.terminal || null;
    this._paneId = p?.pane || null;
    const allSpaces = spaces();
    const allPanes = panes();
    const ownerSpace = this.ownerSpace(allSpaces, allPanes);
    this.machine = ownerSpace?.machine ?? null;
    this.cwd = String(p?.folder || p?.cwd || "").trim() || this.currentSpaceFolder(ownerSpace, allPanes);
    // A standalone agnostic chat has no pane id until it is drawn: Herdr hands
    // a mod pane only its layout props. It binds in `bindVisiblePane` on its
    // first on-screen render, never here, because every hidden copy would
    // otherwise guess the active pane and restore the same conversation.
    if (this.agnostic && !this.terminal && this._paneId && !checking()) {
      try {
        const saved = shared("agent-chat.activeTerminals")?.[this._paneId];
        if (saved?.terminal && terminals().some((t) => t.address === saved.terminal)) {
          this.terminal = saved.terminal;
          this.agnostic = false;
        }
      } catch (_e) {}
    }
    this.layoutBlock = p?.layoutBlock || null;
    this.gitBranch = "";
    this.blocks = [];
    /** The active generation's live blocks; `blocks` may include frozen history and seams. */
    this.activeBlocks = [];
    this.conversation = null;
    /** Cached unified model catalog for the conversation's machine. */
    this.catalog = { updatedAt: null, installed: [], byHarness: {}, entries: [] };
    this.catalogLoadedFor = undefined;
    this.catalogAt = 0;
    this.catalogLoading = false;
    /** Recently used harness/model selections for this machine, newest first. */
    this.recentSelections = [];
    /** The unified picker's staged (not yet applied) selection. */
    this.stagedSelection = null;
    this._selectionTouched = false;
    /** A cross-harness switch waiting for a busy harness (`pendingSwitch.js` shape). */
    this.pendingSwitch = null;
    /** Status/blocked banner while a new harness boots. */
    this.bootStatus = null;
    /** The seam whose handoff overlay is open, or null. */
    this.handoffView = null;
    this._routingPrompt = false;
    this._storage = null;
    this.activeDetail = "";
    this.status = "idle";
    this.inputFocused = false;
    this.pickerOpen = false;
    this.modelMenuOpen = false;
    /** The model menu shows the searchable model list instead of the effort slider. */
    this.modelListOpen = false;
    /** A model picked from the list, waiting for its effort before it is applied. */
    this.pendingModel = null;
    /** True between a slider press and its release, so async catalogues do not move it. */
    this._effortDragging = false;
    /** True while set_value() runs, so its change event is not taken for a drag. */
    this._syncingSlider = false;
    /** When an outside press closed a menu; its trigger's click must not reopen it. */
    this._menuDismissedAt = 0;
    this.sessionMenuOpen = false;
    /**
     * The right-click menu's target, anchored at the click inside its row (or
     * code block), including the excerpt captured when it opened.
     */
    this.contextMenu = null;
    /** Last settled text selection in the feed (`{text, path}`), or null. */
    this.feedSelection = null;
    /** Context excerpts staged alongside the editable draft. */
    this.draftContext = [];
    /** The prompt rail's line under the pointer (renderPromptRail), by ekey. */
    this.railHover = null;
    /** The diff a changed-file chip opened over the feed (renderDiffView), or null. */
    this.diffView = null;
    /** Replies whose changed-file chips are all shown ("+N more" clicked), by ekey. */
    this.allFilesShown = new Set();
    this.copiedKey = null;
    this.pinned = true;
    this.readingBlocks = null;
    this.readingStart = 0;
    this.hasPending = false;
    this.windowStart = 0;
    this.scrollY = 0;
    this.scrollFromBottom = 0;
    this._contentHeight = 0;
    this._feedRowHeights = new Map();
    this._pendingPrepend = null;
    this._feedWidth = -1;
    this._feedHeight = -1;
    this._composerHeight = -1;
    this._drawnStatus = "";
    this._blockKeys = "";
    // Numbered tokens link the draft and queued messages to their attachments.
    this.attachments = new Map();
    this.pickingAttachments = false;
    this.rawText = "";
    this.historyCache = new Map();
    this.rawHistoryCache = new Map();
    this.terminalMetaCache = new Map();
    this.transcriptCache = new Map();
    this.expanded = new Set();
    this.known = [];
    this._signature = "";
    this._updating = false;
    this._updatingSince = 0;
    this._generation = 0;
    this._switchGen = 0;
    /** `_switchGen` of the last feed applied: pacing starts from the second. */
    this._pacedGen = -1;
    /** The reply being revealed: `{ekey, full, shown, original}` (paced-reveal.js). */
    this._reveal = null;
    this._revealPending = false;
    this._verifiedPaths = false;
    this.claudeModels = [];
    this.models = []; // OpenCode's catalogue: { id, modelID, providerID, name }
    this.providers = {}; // providerID → display name
    this.codexModels = [];
    this.agyModels = [];
    this.copilotModels = [];
    this.copilotSwitching = false;
    this.copilotModelState = null;
    this.agyPendingModel = null;
    this.modelsTerminal = null;
    this.modelsAt = 0;
    // Terminals whose OpenCode is reopening: chat text must not reach their shell.
    this.openCodeAttaching = new Set();
    // Terminals running /new or /resume: chat text must not reach their picker.
    this.sessionSwitching = new Set();
    this.modelsLoading = false;
    this._cliLines = 0;
    this._cliFetching = false;
    this._cliExhausted = false;
    this._cliPageUps = 0;
    this._transcriptFetching = false;
    this.hasFileEditor = false;
    this._restoredScrollFor = null;
    this.sendMode = this.loadSendMode();
    this.pendingMessages = new Map();
    this._pendingMessageId = 0;
    this._activeQueuedMessageId = null;
    this._preparingQueuedMessages = new Set();
    /** Attachment references held by sends between the composer and the terminal. */
    this._sendingTexts = new Set();
    this._sendingAttachments = false;

    ensureAgentChatKeyBindings(cx);
    this.handle = cx.focus_handle();

    this.input = TextareaState.new({ placeholder: "Ask anything…", value: "", rows: 1 });
    this.input.set_auto_grow(1, 8);
    this.input.set_soft_wrap(true);
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", (event, cx) => {
      // Enter sends; Shift+Enter is a line break in the message.
      if (event?.shift) {
        cx.notify();
        return;
      }
      this.send(cx);
    });
    // An image paste has no text for the input; it is kept here until sent.
    this.input.on("paste_other", (_e, cx) => this.pasteImage(cx));
    this.input.on("focus", (_e, cx) => {
      // No mark-as-read dance here: focusing the terminal pane to mark it
      // seen would blur this textarea and oscillate focus (focus → dance →
      // blur → refocus → dance), so the composer could never be typed in.
      // Only feed clicks mark the terminal read.
      this.inputFocused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.notify();
    });

    this.modelSearch = InputState.new({ placeholder: "Search models…", value: "" });
    this.modelSearch.on("change", (_e, cx) => cx.notify());

    // The effort slider is retained state: a drag writes into it and the next
    // frame reads it back. Only the release applies the choice to the harness.
    this.effortSlider = SliderState.new({ min: 0, max: 100, step: 1, scale: "linear", value: 0 });
    this.effortSlider.on("change", (_value, cx) => {
      if (!this.modelMenuOpen || this._syncingSlider) return;
      this._effortDragging = true;
      this._effortMoved = true;
      cx.notify();
    });
    this.effortSlider.on("release", (value, cx) => {
      if (!this.modelMenuOpen) return;
      this._effortDragging = false;
      this.commitEffortSlider(value, cx);
    });

    cx.spawn(async (cx) => {
      try {
        this.known = await knownAgents();
        cx.notify();
      } catch (_e) {}
    });

    // `props.demo` ("opencode" | "claude" | "preview") shows a fixed
    // conversation that uses every element, with no agent behind it. See
    // demo-blocks.js.
    // `props.probe` (inspection): `agent-chat.up` / `agent-chat.down` scroll
    // the feed by 300px (`up3`: 900px), `agent-chat.top` pages to the start,
    // and every command writes what the sticky pill and the prompt rail show
    // to /tmp/agent-chat-probe.json.
    if (p?.probe) this.startProbe(cx);
    if (this.demo) {
      this.terminal = "demo";
      this.followFocused = false;
      this.agnostic = false;
      const demoStyle =
        this.demo === "claude"
          ? "claude"
          : this.demo === "preview"
            ? "preview"
            : "opencode";
      this.setBlocks(assignKeys(demoBlocks(demoStyle, p?.part ?? null), []));
      this.activeBlocks = this.blocks;
      this.windowStart = Math.max(0, this.blocks.length - FEED_WINDOW);
      // `props.expand` opens every group, thought and tool call up front.
      if (p?.expand) {
        for (const b of this.blocks) {
          this.expanded.add(b.ekey);
          (b.tools || []).forEach((_x, i) => this.expanded.add(`${b.ekey}:tool${i}`));
          (b.thoughts || []).forEach((_x, i) => this.expanded.add(`${b.ekey}:thought${i}`));
        }
      }
    } else if (this.agnostic) {
      this.conversation = createConversation({ machine: this.machine, cwd: this.cwd });
      this.setBlocks([]);
    }

    // `herdr-app check` calls init() only to validate the view tree; skip
    // background spawns and timers so no tasks are left stranded on reload.
    if (checking()) return;

    if (!this.demo) {
      if (this.terminal) this.restoreConversation(cx);
      this.initUnifiedCatalog(cx);
    }
    this.primeScreenModel(cx);
    if (!this.demo && !p?.probe) this.listenForFileContext(cx);

    // `props.open` ("model" | "models" | "agent" | "session" | "diff" | "context")
    // starts with that picker open, so it can be looked at without a click.
    if (p?.open === "model" || p?.open === "models") {
      this.modelMenuOpen = true;
      this.modelListOpen = p.open === "models";
      this.syncEffortSlider();
      if (this.unifiedPickerEnabled()) this.refreshUnifiedCatalog(cx, true);
      else this.refreshModels(cx);
    } else if (p?.open === "agent") {
      this.pickerOpen = true;
    } else if (p?.open === "session") {
      this.sessionMenuOpen = true;
    } else if (p?.open === "context") {
      const block = [...this.blocks].reverse().find((b) => b.type === "assistant") ?? this.blocks[0];
      if (block) {
        this.contextMenu = {
          owner: `row-${block.ekey}`,
          key: block.key,
          ekey: block.ekey,
          text: this.blockContextText(block),
          anchor: "feed",
          x: 140,
          y: 120,
        };
      }
    } else if (p?.open === "diff") {
      // The first changed file of the last reply that has one.
      const reply = [...this.blocks].reverse().find((b) => b.type === "assistant" && b.changedFiles?.length);
      const file = reply?.changedFiles[0];
      if (file) this.openFileDiff(reply, file, (reply.changes || []).find((c) => c.file === file), cx);
    }

    this.updateGitBranch();
    this.probeFileEditor(cx);
    this._shown = this.isShown();
    if (this._shown) this.update(cx);
    else this.publishActiveTerminal();
    if (this._shown && !this.modelMenuOpen && !this.pickerOpen) {
      cx.timer.after(50, () => {
        if (this.isShown() && !this.modelMenuOpen && !this.pickerOpen) {
          this.input.focus();
        }
      });
    }
    cx.timer.every(1000, (cx) => this.poll(cx));
    cx.timer.every(60000, (cx) => { if (window()?.visible) this.probeFileEditor(cx); });
    if (!this.demo && !checking()) {
      openChats.add(this);
      cx.timer.every(TERMINAL_GC_INTERVAL_MS, (cx) => this.collectUnusedTerminals(cx));
    }
  }

  /** This chat as the parent of the terminals it spawns (`terminal-gc.js`). */
  ownerKey() {
    return ownerKey({ paneId: this._paneId, hostTerminal: this.hostTerminal });
  }

  /**
   * Ends spawned harness terminals whose chat is gone, and ones a harness switch
   * replaced (`terminal-gc.js`). Any open chat runs it, for all of them. A
   * terminal goes only when two passes in a row agree.
   */
  collectUnusedTerminals(cx) {
    if (terminalGcRunning || Date.now() - lastTerminalGc < TERMINAL_GC_INTERVAL_MS - 1000) return;
    terminalGcRunning = true;
    lastTerminalGc = Date.now();
    cx.spawn(async () => {
      try {
        const conversations = await listConversations(this.catalogStorage());
        const world = gcWorld();
        const published = publishedChats(world);
        const chats = [...openChats];
        const plan = planTerminalGc({
          appId: installId(),
          world,
          conversations,
          openConversations: new Set(
            [...published.map((entry) => entry.conversationId), ...chats.map((chat) => chat.conversation?.id)].filter(Boolean)
          ),
          inUse: new Set([...published, ...chats].map((chat) => chat.terminal).filter(Boolean)),
        });
        // Messages still queued for a replaced agent are delivered first.
        plan.superseded = plan.superseded.filter(
          ({ address }) => this.readQueue(this.queueKey(address)).length === 0
        );
        const before = terminalGcSuspects;
        terminalGcSuspects = new Set([...plan.orphans, ...plan.superseded].map(({ address }) => address));
        await runTerminalGc({ exec, plan, confirmed: (address) => before.has(address) });
      } catch (_e) {
      } finally {
        terminalGcRunning = false;
      }
    });
  }

  /** Shared storage adapter for the unified catalog, selection and conversations. */
  catalogStorage() {
    if (!this._storage) {
      this._storage = {
        get: (key) => {
          try {
            return shared(key);
          } catch (_e) {
            return null;
          }
        },
        set: (key, value) => {
          try {
            setShared(key, value);
          } catch (_e) {}
        },
      };
    }
    return this._storage;
  }

  /** The space that owns this chat pane (or its terminal), falling back to the active space. */
  ownerSpace(allSpaces = spaces(), allPanes = panes()) {
    const myPane =
      (this._paneId && allPanes.find((p) => p.pane === this._paneId)) ||
      (this.terminal && allPanes.find((p) => p.terminal === this.terminal)) ||
      null;
    if (myPane?.tab) {
      const owned = allSpaces.find((sp) => (sp.tabs ?? []).some((tab) => tab.id === myPane.tab));
      if (owned) return owned;
    }
    return allSpaces.find((sp) => sp.active) || null;
  }

  /** Effective project folder for the chat's space (pinned location, live pane cwd, or space folder). */
  currentSpaceFolder(space = null, allPanes = panes()) {
    const target = space ?? this.ownerSpace(spaces(), allPanes);
    return resolveSpaceFolder(target, {
      panes: allPanes,
      pinnedSpaces: shared("spaces.pinned") ?? [],
      pinnedLocations: shared("spaces.pinned_locations") ?? null,
    });
  }

  /** The machine whose catalog and conversations this view uses (`null` = local). */
  catalogMachine() {
    const activeSpace = this.ownerSpace();
    if (this.conversation && this.conversation.machine !== undefined && this.conversation.machine !== null) {
      return this.conversation.machine;
    }
    return terminalMachine(this.terminal) ?? this.machine ?? activeSpace?.machine ?? null;
  }

  /** Whether the unified harness-agnostic picker is active (not in demo/check mode). */
  unifiedPickerEnabled() {
    return !this.demo && !checking();
  }

  /** The normalized harness of the active generation/terminal, or "". */
  activeHarness() {
    if (this.demo) return "claude-code";
    const gen = activeGenerationOf(this.conversation);
    if (gen?.harness && this.conversation && (!this.terminal || gen.terminal === this.terminal)) {
      return normalizeHarnessId(gen.harness);
    }
    if (this.terminal) {
      const app = agentApp(findAgent(this.terminal));
      if (app) return normalizeHarnessId(app);
    }
    if (gen?.harness) return normalizeHarnessId(gen.harness);
    if (this.stagedSelection?.harness) return normalizeHarnessId(this.stagedSelection.harness);
    return "";
  }

  /** Adds harness/model display labels to a selection from catalog or saved memory. */
  selectionWithLabels(selection) {
    if (!selection) return null;
    const harness = normalizeHarnessId(selection.harness);
    const meta = getHarness(harness);
    const entry = this.findCatalogEntry({ ...selection, harness });
    if (entry) {
      const base = selectionFromEntry(entry);
      const effort =
        selection.effort !== undefined && selection.effort !== null
          ? selection.effort
          : base.effort;
      return { ...base, effort: effort ?? null };
    }
    const modelId = selection.modelId ?? null;
    return {
      harness,
      modelId,
      modelLabel:
        selection.modelLabel ||
        (modelId ? prettyModel(String(modelId)) || String(modelId) : ""),
      providerID: selection.providerID ?? null,
      providerName: selection.providerName || selection.providerID || null,
      harnessLabel: meta?.label || selection.harnessLabel || harness,
      effort: selection.effort ?? null,
    };
  }

  /** Finds one catalog entry matching a selection's harness/model/provider. */
  findCatalogEntry(selection) {
    if (!selection) return null;
    const entries = Array.isArray(this.catalog?.entries) ? this.catalog.entries : [];
    const harness = normalizeHarnessId(selection.harness);
    return (
      entries.find((entry) => {
        if (normalizeHarnessId(entry.harness) !== harness) return false;
        if (selection.modelId && String(entry.id) !== String(selection.modelId)) return false;
        if (
          selection.providerID !== undefined &&
          selection.providerID !== null &&
          (entry.providerID || null) !== selection.providerID
        ) {
          return false;
        }
        return true;
      }) || null
    );
  }

  /** Reads the cached catalog immediately and refreshes it in the background. */
  initUnifiedCatalog(cx) {
    if (this.demo || checking()) return;
    const machine = this.catalogMachine();
    const storage = this.catalogStorage();
    this.catalogLoadedFor = machine;
    cx.spawn(async (cx) => {
      try {
        const cached = await readCatalogCache(storage, machine);
        if (this.catalogMachine() !== machine) return;
        this.catalog = cached;
        this.recentSelections = await readRecentSelections(storage, machine);
        if (this.catalogMachine() !== machine) return;
        if (this.agnostic && !this.stagedSelection && !this._selectionTouched) {
          const initial = await resolveInitialSelection({
            storage,
            machineKey: machine,
            catalog: cached,
          });
          const chosen = initial || (await readLastSelection(storage, machine));
          if (this.catalogMachine() === machine && !this._selectionTouched) {
            this.stagedSelection = chosen ? this.selectionWithLabels(chosen) : null;
          }
        }
      } catch (_e) {}
      cx.notify();
      this.refreshUnifiedCatalog(cx, true);
    });
  }

  /** Refreshes the unified catalog in the background (cache-first UI stays up). */
  refreshUnifiedCatalog(cx, force = false) {
    if (this.demo || checking()) return;
    const machine = this.catalogMachine();
    if (this.catalogLoadedFor !== machine && this.catalogLoadedFor !== undefined && !this.catalogLoading) {
      this.initUnifiedCatalog(cx);
      return;
    }
    if (this.catalogLoading) return;
    const age = Date.now() - (this.catalogAt || 0);
    if (!force && this.catalogAt && age < 15_000) return;
    const storage = this.catalogStorage();
    this.catalogLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const fresh = await refreshCatalog({ storage, exec, on: machine });
        if (this.catalogMachine() !== machine) return;
        this.catalog = fresh;
        this.catalogAt = Date.now();
        this.catalogLoadedFor = machine;
        if (this.agnostic) {
          const current = this.stagedSelection ? this.findCatalogEntry(this.stagedSelection) : null;
          if (!this._selectionTouched && (!this.stagedSelection || !current)) {
            const initial = await resolveInitialSelection({
              storage,
              machineKey: machine,
              catalog: fresh,
            });
            const chosen = initial || (await readLastSelection(storage, machine));
            if (this.catalogMachine() === machine && !this._selectionTouched) {
              this.stagedSelection = chosen ? this.selectionWithLabels(chosen) : null;
            }
          } else if (current && this.stagedSelection) {
            const base = selectionFromEntry(current);
            const efforts = Array.isArray(current.efforts) ? current.efforts : [];
            this.stagedSelection = {
              ...base,
              effort:
                this.stagedSelection.effort && efforts.includes(this.stagedSelection.effort)
                  ? this.stagedSelection.effort
                  : base.effort,
            };
          }
        }
      } catch (_e) {}
      finally {
        if (this.catalogMachine() === machine) this.catalogLoading = false;
        cx.notify();
      }
    });
  }

  /** Re-reads this machine's recently used selections for the model list. */
  loadRecentSelections(cx, machine = this.catalogMachine()) {
    if (this.demo || checking()) return;
    const storage = this.catalogStorage();
    cx.spawn(async (cx) => {
      try {
        const recent = await readRecentSelections(storage, machine);
        if (this.catalogMachine() !== machine) return;
        this.recentSelections = recent;
      } catch (_e) {}
      cx.notify();
    });
  }

  /** Restores the conversation stored for the connected terminal, if any. */
  restoreConversation(cx) {
    if (this.demo || checking() || !this.terminal) return;
    const terminal = this.terminal;
    const storage = this.catalogStorage();
    cx.spawn(async (cx) => {
      try {
        const conv = await findConversationByTerminal(storage, terminal);
        if (!conv || this.terminal !== terminal) return;
        this.conversation = conv;
        if (conv.machine !== undefined && conv.machine !== null) this.machine = conv.machine;
        if (conv.cwd) this.cwd = conv.cwd;
        this.rebuildDisplayBlocks();
        cx.notify();
      } catch (_e) {}
    });
  }

  /** Reloads the current conversation from storage (used by Reload). */
  reloadConversation(cx) {
    if (this.demo || checking()) return;
    const storage = this.catalogStorage();
    const id = this.conversation?.id || null;
    const terminal = this.terminal;
    cx.spawn(async (cx) => {
      try {
        const saved = id
          ? await loadConversation(storage, id)
          : terminal
            ? await findConversationByTerminal(storage, terminal)
            : null;
        if (!saved || (terminal && this.terminal !== terminal)) return;
        this.conversation = saved;
        if (saved.machine !== undefined && saved.machine !== null) this.machine = saved.machine;
        if (saved.cwd) this.cwd = saved.cwd;
        this.rebuildDisplayBlocks();
        cx.notify();
        if (this.terminal && !this.agnostic) this.refreshLater(cx);
      } catch (_e) {}
    });
  }

  /** Whether older generations are frozen into the feed (composed view). */
  hasFrozenGenerations() {
    return Boolean(this.conversation && (this.conversation.generations?.length || 0) > 1);
  }

  /**
   * Maps active-generation blocks to the displayed feed: a single generation
   * renders directly as before; multi-generation conversations stitch frozen
   * generations, seams and the active live blocks with unique row keys.
   */
  displayBlocksFrom(activeBlocks) {
    const live = Array.isArray(activeBlocks) ? activeBlocks : [];
    if (!this.conversation || (this.conversation.generations?.length || 0) <= 1) return live;
    const composed = composeConversationBlocks(this.conversation, live);
    return assignKeys(composed, this.blocks);
  }

  /** Composed blocks for handoff digest building (includes prior generations). */
  composedBlocksForDigest() {
    if (this.conversation && this.conversation.generations?.length) {
      return composeConversationBlocks(this.conversation, this.activeBlocks || []);
    }
    return this.blocks || [];
  }

  /** Re-composes the feed after a conversation or generation change. */
  rebuildDisplayBlocks() {
    if (!this.hasFrozenGenerations()) return;
    const active = this.activeBlocks || [];
    const display = this.displayBlocksFrom(active);
    this.setBlocks(display);
    this.windowStart = Math.max(0, this.blocks.length - FEED_WINDOW);
    this._signature = "";
    this._blockKeys = "";
  }

  /** Probes whether the optional `file-editor` mod is installed before wiring file links to it. */
  probeFileEditor(cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      let installed = false;
      try {
        await readTextFile(`${appHome()}/mods/file-editor/mod.json`);
        installed = true;
      } catch (_e) {
        installed = false;
      }
      if (this.hasFileEditor !== installed) {
        this.hasFileEditor = installed;
        cx.notify();
      }
    });
  }

  /**
   * Reads the current git branch from Herdr's live pane data. The pane already
   * carries the branch, so this costs no `git` process per poll.
   */
  updateGitBranch() {
    const pane = panes().find((p) => p.terminal === this.terminal && p.branch);
    this.gitBranch = pane?.branch || spaces().find((s) => s.active)?.branch || "";
  }

  /** Returns current active workspace or folder name. */
  workspaceName() {
    const s = spaces().find((sp) => sp.active);
    if (s?.name) return s.name;
    const term = terminals().find((t) => t.address === this.terminal);
    if (term?.cwd) {
      const parts = term.cwd.split("/").filter(Boolean);
      return parts.pop() || "workspace";
    }
    return "workspace";
  }

  /** Runs an update from an event handler with a context that survives awaits. */
  refreshLater(cx) {
    cx.spawn(async (cx) => {
      await this.update(cx);
    });
  }

  /**
   * Removes cached state for closed terminals and enforces an LRU cap so
   * memory stays bounded across long sessions.
   * @param {number} [maxEntries]
   */
  pruneTerminalCaches(maxEntries = 25) {
    const live = new Set(terminals().map((t) => t.address));
    const caches = [this.transcriptCache, this.historyCache, this.rawHistoryCache, this.terminalMetaCache, this.pendingMessages];
    for (const cache of caches) {
      if (live.size > 0) {
        for (const key of cache.keys()) {
          if (key !== this.terminal && !live.has(key)) cache.delete(key);
        }
      }
      while (cache.size > maxEntries) {
        let evicted = false;
        for (const key of cache.keys()) {
          if (key !== this.terminal) {
            cache.delete(key);
            evicted = true;
            break;
          }
        }
        if (!evicted) break;
      }
    }
  }

  /** Switches the chat view to a different agent terminal. */
  switchTo(address, cx) {
    if (!address) return;
    const conversationMatches =
      address === "demo" ||
      Boolean(this.conversation?.generations?.some((generation) => generation.terminal === address));
    if (!conversationMatches) {
      this.conversation = null;
      this.stagedSelection = null;
      this._selectionTouched = false;
      if (address !== "demo") this.agnostic = false;
    }
    this.terminal = address;
    this._doneReadFor = null;
    this._feedSource = null;
    this.status = "idle";
    const term = terminals().find((t) => t.address === address);
    const createdMs = term?.created_ms || 0;
    if (this.terminalMetaCache.get(address) !== createdMs) {
      if (this.terminalMetaCache.has(address)) this.pendingMessages.delete(address);
      this.terminalMetaCache.set(address, createdMs);
      this.historyCache.delete(address);
      this.rawHistoryCache.delete(address);
      this.transcriptCache.delete(address);
    }
    this.pruneTerminalCaches();
    // A poll still running for the previous agent must not land on this one:
    // a new generation makes it drop its result, and clearing the busy flag
    // lets the refresh below run now instead of being skipped.
    this._generation++;
    this._switchGen++;
    this.diffView = null;
    this.handoffView = null;
    this.contextMenu = null;
    this.feedSelection = null;
    this._feedRowHeights.clear();
    this._updating = false;
    this._contentHeight = 0;
    this._pendingPrepend = null;
    this.scrollY = 0;
    const cachedTranscript = this.transcriptCache.get(address) || null;
    if (cachedTranscript) {
      this.transcriptCache.delete(address);
      this.transcriptCache.set(address, cachedTranscript);
    }
    this.transcript = cachedTranscript;
    const cachedBlocks = this.historyCache.get(address) || [];
    if (cachedBlocks.length > 0) {
      this.historyCache.delete(address);
      this.historyCache.set(address, cachedBlocks);
    }
    this.activeBlocks = cachedBlocks;
    this.setBlocks(this.displayBlocksFrom(cachedBlocks));
    this.rawText = this.rawHistoryCache.get(address) || "";
    this._liveScreen = null;
    this._transcriptQuota = null;
    this._screenAt = 0;
    this._readFor = cachedBlocks.length > 0 ? address : null;
    this.sendMode = this.loadSendMode(address);
    this._signature = "";
    this._blockKeys = "";
    this._lastText = undefined;
    this.expanded.clear();
    this._cliLines = 0;
    this._cliFetching = false;
    this._cliExhausted = false;
    this._cliPageUps = 0;
    this._transcriptFetching = false;
    this._restoredScrollFor = null;
    this.returnToLive(cx);
    this.updateGitBranch();
    this.primeScreenModel(cx);
    this.refreshLater(cx);
  }

  /**
   * Immediately reads the terminal's visible screen and refreshes its model
   * catalogue so the active CLI model appears on startup without waiting for a poll.
   */
  primeScreenModel(cx) {
    if (checking() || this.demo || !this.terminal) return;
    const terminal = this.terminal;
    const switchGen = this._switchGen;
    const app = agentApp(findAgent(terminal));
    if (app) this.refreshModels(cx);
    cx.spawn(async (cx) => {
      try {
        const text = await this.readLiveScreen(terminal);
        if (this.terminal !== terminal || this._switchGen !== switchGen || text === null) return;
        this.recordLiveScreen(text, cx);
        this._screenAt = Date.now();
        if (app === "codex") {
          if (this.codexModelScreen?.terminal !== terminal || text !== this.codexModelScreen.text) {
            this.codexModelScreen = { terminal, text };
            cx.notify();
          }
        } else if (text !== this.rawText) {
          this.rawText = text;
          cx.notify();
        }
      } catch (_e) {}
    });
  }

  /** Reads the visible screen without fetching scrollback or sending keys. */
  async readLiveScreen(terminal) {
    const res = await hc(["read", terminal, "--lines", "0", "--json"]);
    if (res.code !== 0 || !res.stdout) return null;
    return JSON.parse(res.stdout)?.text || "";
  }

  /** Tracks menus from the visible screen independently of transcript and model readers. */
  recordLiveScreen(text, cx) {
    if (this._liveScreen?.text === text) return;
    this._liveScreen = { text, choice: parseScreenChoice(text) };
    cx.notify();
  }

  /**
   * Whether this copy is actually on screen. Herdr keeps a hidden mod's
   * timers running (another tab, a settled tab, a hidden layout block, or
   * behind a zoomed sibling), so polling there only steals frames from the
   * TUI the person is using.
   *
   * A pane created with `pane.split {mod, props}` gets only its props, not its
   * pane id. When the copy was opened for a terminal, the chat pane is the one
   * in that terminal's tab; otherwise the active tab is used as a coarse
   * "is any chat visible" signal.
   * @returns {boolean}
   */
  isShown() {
    const windowActive = window()?.active ?? false;
    // The probe tab sits away from its terminal's pane, and is driven while
    // another app may be in front: it always reads.
    if (this._probeOn) return true;
    if (this.layoutBlock) return windowActive && isLayoutBlockShown(layout(), this.layoutBlock);
    const { shown, paneId } = resolvePaneVisibility({
      paneId: this._paneId,
      hostTerminal: this.hostTerminal,
      panes: panes(),
      focused: focused(),
      windowActive,
      overlay: Boolean(props()?.overlay),
      floating: placement() !== null,
    });
    if (paneId) this._paneId = paneId;
    return shown;
  }

  async poll(cx) {
    if (this.demo) return;
    if (!window()?.visible && !this._probeOn && (!this.terminal || this.currentQueue().length === 0)) return;
    const shown = this.isShown();
    // Plain state for the working line's own timer: no render happens here.
    this.workingClock.sync(
      { active: shown && this.status === "working", detail: this.activeDetail, key: this.terminal || "" },
      Date.now()
    );
    // A status change alone (no new feed) can settle a delivered bubble.
    if (this.settlePending()) cx.notify();
    if (shown !== this._shown) {
      this._shown = shown;
      // Drop the working spinner while hidden: it is a native animation, so
      // leaving it on keeps the window painting for a pane nobody sees.
      cx.notify();
      if (!shown) {
        // Watches are shared by every mod (64 at once): a hidden chat gives its
        // slot back, and the next read once shown watches again.
        this.syncTranscriptWatch(cx, null);
        // A hidden chat does not render, so publish the null status fallback
        // here; otherwise its last snapshot (often "working") stays in the
        // Agents panel until the pane is shown again.
        this.publishActiveTerminal();
      } else {
        // Switching to this chat tab acknowledges a finished (`done`) turn.
        this.markTerminalRead(cx);
      }
    }
    if (!shown) {
      // Queued messages should still dispatch when the agent finishes while this tab is hidden.
      if (this.terminal && !this._activeQueuedMessageId && this.currentQueue().length > 0) {
        const liveStatus = findAgent(this.terminal)?.status;
        if (["idle", "done"].includes(liveStatus)) {
          this.status = liveStatus;
          this.drainQueue(cx);
        }
      }
      return;
    }
    // Scrolled into a turn whose prompt is not loaded: page earlier batches in,
    // the way "Load earlier messages" does, one per poll, until one holds it.
    // The budget counts batches read in a row without finding a prompt.
    if (!this._promptMissing || this._promptSearchGen !== this._switchGen) {
      this._promptSearchGen = this._switchGen;
      this._promptLoads = 0;
    }
    if (this._promptMissing && !this._transcriptFetching) {
      if (this.readingBlocks && this.readingStart > 0) {
        // Older rows already loaded come first: no read needed.
        this.loadEarlier(cx);
      } else if (this._promptLoads < PROMPT_SEARCH_TRIES) {
        this._promptLoads++;
        this.fetchEarlierFromTranscript(cx, { untilPrompt: true });
      }
    }

    if (this.followFocused) {
      const f = focused();
      const current =
        f?.agent || (f?.terminal && agents().some((a) => a.address === f.terminal) ? f.terminal : null);
      if (current && current !== this.terminal) {
        this.switchTo(current, cx);
        return;
      }
    }
    const idle =
      this.status !== "working" &&
      !this._routingPrompt &&
      !this.pendingSwitch &&
      this.currentQueue().length === 0 &&
      !this._promptMissing;
    const nowMs = Date.now();
    if (idle && nowMs - (this._lastIdlePollAt || 0) < 5000) return;
    this._lastIdlePollAt = nowMs;
    await this.update(cx);
    if (this.pendingSwitch && !this._routingPrompt && pendingSwitchReady(this.status)) {
      this.flushPendingSwitch(cx);
    }
  }

  /** Refreshes the conversation and the connected terminal's interactive state. */
  async update(cx) {
    if (this.demo) return;
    if (this.agnostic && !this.terminal) return;
    const now = Date.now();
    if (this._updating && now - (this._updatingSince || 0) < 30_000) return;
    this._updating = true;
    this._updatingSince = now;
    const gen = ++this._generation;
    try {
      if (!this.terminal) this.terminal = resolveTerminal();
      if (!this.terminal) return;
      const term = terminals().find((t) => t.address === this.terminal);
      const createdMs = term?.created_ms || 0;
      if (this.terminalMetaCache.get(this.terminal) !== createdMs) {
        if (this.terminalMetaCache.has(this.terminal)) this.pendingMessages.delete(this.terminal);
        this.terminalMetaCache.set(this.terminal, createdMs);
        this.historyCache.delete(this.terminal);
        this.rawHistoryCache.delete(this.terminal);
        this.transcriptCache.delete(this.terminal);
        this.rawText = "";
        this._liveScreen = null;
        this._screenAt = 0;
        this._transcriptQuota = null;
        this.transcript = null;
        this._feedSource = null;
      }
      if (agentApp(findAgent(this.terminal))) this.refreshModels(cx);

      // Claude Code: read its own transcript (real Markdown, tool results).
      if (await this.updateFromTranscript(cx, gen)) {
        this.updateGitBranch();
        return;
      }

      const historyLines = this._cliLines ?? 0;
      const res = await hc(["read", this.terminal, "--lines", String(historyLines), "--json"]);
      if (gen !== this._generation) return;
      if (res.code !== 0 || !res.stdout) return;
      const data = JSON.parse(res.stdout);
      const screen = historyLines ? await this.readLiveScreen(this.terminal) : data.text || "";
      if (gen !== this._generation) return;
      if (screen !== null) this.recordLiveScreen(screen, cx);
      const liveAgent = findAgent(this.terminal);
      const reportedStatus = data.why || liveAgent?.status || "idle";
      const newStatus = this.normalizeReadStatus(
        resolveReportedStatus(
          this._liveScreen?.choice?.confirmed
            ? "blocked"
            : reportedStatus === "blocked" && terminalQuotaFailure(data.text)
            ? "error"
            : reportedStatus,
          screen,
          Boolean(this.pendingQuestion())
        )
      );
      if (this._lastText === data.text && this.status === newStatus) return;
      if (gen !== this._generation) return;
      this._lastText = data.text;
      this.status = newStatus;
      this.rawText = data.text || "";
      this.rawHistoryCache.set(this.terminal, this.rawText);

      // Some startup menus have no keyboard footer. Keep their content out of an empty feed too.
      const cached = this.historyCache.get(this.terminal) || [];
      const choice = this.screenChoice();
      const startupMenu = cached.length === 0 && choice && !choice.confirmed;
      const parsed = startupMenu ? [] : parseConversation(data.text);
      let blocks;
      if (data.complete === true && !(choice && parsed.length === 0)) {
        blocks = parsed;
        this.historyCache.set(this.terminal, parsed);
      } else {
        // While working, `hc read` returns only the screen (complete: false).
        // Keep the cached earlier turns above the live screen turns.
        blocks = spliceHistory(cached, parsed);
        if (cached.length === 0) {
          this.historyCache.set(this.terminal, parsed);
        }
      }
      // Fresh objects: cached blocks are shared, keys are written onto them.
      blocks = assignKeys(blocks.map((b) => ({ ...b })), this.blocks);

      if (gen !== this._generation) return;
      this._feedSource = `screen:${this.terminal}`;
      this.applyBlocks(blocks, cx);
      this.updateGitBranch();
    } catch (_err) {
      // A failed poll leaves the last good state on screen.
    } finally {
      if (gen === this._generation) {
        this._updating = false;
        this.drainQueue(cx);
      }
    }
  }

  /**
   * Keeps a folder watch on the current local JSONL transcript's folder. A
   * change there refreshes the chat at once instead of on the next poll, and
   * while the watch is quiet the reader skips its file read (followJsonl).
   * Remote transcripts, OpenCode's database and readers without a byte offset
   * keep polling. A watch that cannot start (Herdr allows 64 at once) leaves
   * the reader polling as before. Any change in the folder counts: Herdr
   * reports canonical paths, which differ from the reader's when part of the
   * path is a symlink, and a read with nothing new is cheap.
   * @param {any} cx
   * @param {object|null} [reader] the transcript to follow; null releases the watch
   */
  syncTranscriptWatch(cx, reader = this.transcript) {
    // A hidden chat holds no watch (a read that started while shown may end
    // after the pane was hidden).
    if (!this._shown) reader = null;
    const path = reader?.path;
    const dir =
      path && !reader.machine && typeof reader.offset === "number" ? path.slice(0, path.lastIndexOf("/")) : null;
    const current = this._watch;
    if (current && current.dir === dir && current.reader === reader) return;
    if (current) {
      current.reader.watched = false;
      this._watch = null;
      current.handle?.cancel();
    }
    if (!dir || checking()) return;
    const watch = { dir, reader, handle: null };
    this._watch = watch;
    cx.spawn(async (cx) => {
      while (this._watch === watch) {
        let paths;
        try {
          watch.handle = watchFolder(dir);
          // Events before this watch started were not seen: read once.
          reader.changed = true;
          reader.watched = true;
          paths = await watch.handle;
        } catch (_e) {
          break;
        }
        if (this._watch !== watch) break;
        // [] is a cancel or a reclaimed watch: start it again, after a pause
        // so a watch that keeps ending at once cannot spin.
        if (paths.length === 0) {
          await new Promise((resolve) => cx.timer.after(1000, resolve));
          continue;
        }
        reader.changed = true;
        if (this._shown && reader === this.transcript) this.update(cx);
      }
      reader.watched = false;
      if (this._watch === watch) this._watch = null;
    });
  }

  /**
   * Reads the agent's session store and polls the visible terminal for interactive prompts.
   * @param {any} cx
   * @param {number} [gen]
   * @returns {Promise<boolean>} false when the terminal has no transcript, so
   *   the caller falls back to reading the screen.
   */
  async updateFromTranscript(cx, gen) {
    const live = findAgent(this.terminal);
    const Reader = {
      "claude-code": ClaudeTranscript,
      opencode: OpenCodeTranscript,
      codex: CodexTranscript,
      antigravity: AntigravityTranscript,
      agy: AntigravityTranscript,
      copilot: CopilotTranscript,
    }[agentApp(live)];
    if (!Reader) {
      this.syncTranscriptWatch(cx, null);
      return false;
    }
    if (!(this.transcript instanceof Reader) || this.transcript.terminal !== this.terminal) {
      const previous = this.transcript;
      const cached = this.transcriptCache.get(this.terminal);
      this.transcript =
        cached instanceof Reader && cached.terminal === this.terminal
          ? cached
          : new Reader(this.terminal);
      if (previous !== this.transcript) this._feedSource = null;
      this.transcriptCache.delete(this.terminal);
      this.transcriptCache.set(this.terminal, this.transcript);
      this.pruneTerminalCaches();
    }
    let result = await this.transcript.refresh((live?.status || "idle") === "working");
    if (gen !== undefined && gen !== this._generation) return true;
    this.syncTranscriptWatch(cx);
    const ownsFeed = this._feedSource === `transcript:${this.terminal}`;
    if (!result && !ownsFeed) return false;

    const isCodex = this.transcript instanceof CodexTranscript;
    const isAntigravity = this.transcript instanceof AntigravityTranscript;
    // The transcript may have no entry for a dialog, even if it already knows the model.
    const now = Date.now();
    if (!this._screenAt || now - this._screenAt > 1000) {
      this._screenAt = now;
      const terminal = this.terminal;
      const text = await this.readLiveScreen(terminal);
      if (gen !== undefined && gen !== this._generation) return true;
      if (text !== null) {
        this.recordLiveScreen(text, cx);
        if (isCodex) {
          if (!this.codexSwitching && text !== this.currentCodexScreen()) {
            this.codexModelScreen = { terminal, text };
            cx.notify();
          }
        } else if (text !== this.rawText) {
          this.rawText = text;
          cx.notify();
        }
      }
    }

    const reportedStatus = findAgent(this.terminal)?.status || "idle";
    const screenText = this._liveScreen?.text || "";
    const quota = (isAntigravity || isCodex) && reportedStatus !== "working"
      ? terminalQuotaFailure(screenText)
      : null;
    const nextStatus = this.normalizeReadStatus(resolveReportedStatus(
      this._liveScreen?.choice?.confirmed
        ? "blocked"
        : quota && reportedStatus === "blocked" ? "error" : reportedStatus,
      screenText,
      Boolean(this.pendingQuestion(result?.blocks))
    ));
    if (!result) {
      // A temporarily busy store still owns the feed. The terminal's status remains live.
      if (nextStatus !== this.status) {
        this.status = nextStatus;
        cx.notify();
      }
      return true;
    }

    // If the initial tail does not yet fill approximately one screen of
    // meaningful conversation, pull earlier batches automatically. While no
    // user prompt is loaded at all, keep pulling well past that screen-fill
    // budget: a single giant turn (hundreds of transcript rows of tool calls
    // and commentary) puts its prompt far behind the tail, and without it the
    // sticky pill has no last message to glimpse.
    const first = this._signature === "";
    const vh = this._feedHeight > 0 ? this._feedHeight : 600;
    const colW = Math.min(COLUMN, this._feedWidth > 0 ? this._feedWidth : COLUMN);
    if (
      first &&
      typeof this.transcript.loadEarlier === "function" &&
      this.transcript.hasEarlier &&
      needsInitialEarlierLoad(result.blocks, vh, colW)
    ) {
      let loads = 0;
      while (loads < INITIAL_USERLESS_LOADS && this.transcript.hasEarlier && needsInitialEarlierLoad(result.blocks, vh, colW)) {
        const hasUser = result.blocks.some((b) => b?.type === "user" && stickyUserLabel(b));
        if (hasUser && loads >= INITIAL_EARLIER_LOADS) break;
        const earlier = await this.transcript.loadEarlier();
        if (gen !== undefined && gen !== this._generation) return true;
        loads++;
        if (!earlier?.changed || !Array.isArray(earlier.blocks)) break;
        result = { blocks: earlier.blocks, changed: true };
      }
    }

    // Antigravity writes a model/effort switch to its transcript only with the
    // next prompt, and Codex may not have flushed it yet (a fresh session has
    // no rollout entries at all), so the switch is read off the screen footer
    // and shown as a live notice until the transcript carries it.
    // OpenCode logs every switch as a `model-switched` row, but only once a
    // session exists; before the first prompt the footer is all there is.
    const isFreshOpenCode = this.transcript instanceof OpenCodeTranscript && !this.transcript.sessionId;
    let screenSeen = null;
    if (isAntigravity) screenSeen = parseScreenModel(this.rawText, "antigravity");
    else if (isCodex) {
      const codexScreen = this.currentCodexScreen();
      screenSeen = codexScreenModel(codexScreen, this.codexModels) || parseScreenModel(codexScreen, "codex");
    } else if (isFreshOpenCode) {
      const seen = this.openCodeFooter();
      const known = seen?.model ? resolveOpenCodeModel(this.models, this.providers, seen.model) : null;
      // No "· variant" in the footer means the model default.
      screenSeen = seen ? { model: known?.name || seen.model, effort: seen.effort || "default" } : null;
    }
    const switchNoticeChanged =
      (isAntigravity || isCodex || isFreshOpenCode) && this.trackScreenSwitch(result.blocks, screenSeen);

    const quotaText = quota?.text ?? null;
    const quotaChanged = quotaText !== this._transcriptQuota;
    this._transcriptQuota = quotaText;
    // After a screen fallback drew the feed, the unchanged transcript must
    // still replace it.
    if (!result.changed && !first && ownsFeed && !quotaChanged && !switchNoticeChanged && nextStatus === this.status) {
      return true;
    }
    this.status = nextStatus;
    let blocks = result.blocks;
    // An OpenCode session logs its own switches; a notice from before it is stale.
    const screenNotices = isAntigravity || isCodex || isFreshOpenCode;
    if (screenNotices && this._screenSwitch?.terminal === this.terminal && this._screenSwitch.notices.length) {
      // Skip a live notice once the transcript shows the same switch itself.
      const lastUser = blocks.findLastIndex((block) => block.type === "user");
      const logged = new Set(
        blocks.slice(lastUser + 1).filter((block) => block.type === "notice").map((block) => block.text.toLowerCase())
      );
      const live = this._screenSwitch.notices.filter((notice) => !logged.has(notice.text.toLowerCase()));
      if (live.length) blocks = [...blocks, ...live];
    }
    if (quota) {
      const lastUser = blocks.findLastIndex((block) => block.type === "user");
      const hasQuotaNotice = blocks.slice(lastUser + 1).some(
        (block) => block.type === "notice" && block.text?.includes(quota.text)
      );
      if (!hasQuotaNotice) blocks = [...blocks, { type: "notice", tone: "error", text: quota.text }];
    }
    const keyed = assignKeys(blocks, this.blocks);
    this.historyCache.delete(this.terminal);
    this.historyCache.set(this.terminal, keyed);
    this._feedSource = `transcript:${this.terminal}`;
    this.applyBlocks(keyed, cx);
    return true;
  }

  /**
   * Puts new blocks on screen if anything drawn changed. While the person is
   * at the bottom, the reversed feed keeps the newest turn visible by itself;
   * once they scroll up, the frozen window stays put and only the new-content
   * pill changes.
   */
  applyBlocks(blocks, cx) {
    const messagesConfirmed = this.reconcilePendingMessages(blocks);
    if (this._readFor !== this.terminal) {
      // The first read for this terminal landed: the empty state may now say
      // "start the conversation" instead of "loading".
      this._readFor = this.terminal;
      cx.notify();
    }
    const display = this.displayBlocksFrom(blocks);
    const blockKeys = display.map((b) => b.key).join(",");
    const signature = `${this.status}|${blockKeys}`;
    if (signature === this._signature) {
      this.activeBlocks = blocks;
      if (messagesConfirmed) cx.notify();
      return;
    }
    const contentChanged = blockKeys !== this._blockKeys;
    this._signature = signature;
    this._blockKeys = blockKeys;
    // Only once this terminal's feed is on screen: its first read, a reload or
    // a switch back draws history at once.
    const paceable = this._pacedGen === this._switchGen;
    this._pacedGen = this._switchGen;
    this.activeBlocks = blocks;
    this.setBlocks(paceable ? this.paceTail(display, cx) : this.endReveal(display));

    if (this.restoreScrollState()) {
      cx.notify();
      return;
    }

    if (this.readingBlocks || !this.pinned) {
      const wasPending = this.hasPending;
      if (contentChanged) this.hasPending = true;
      // Repaint once when content starts queueing and on status changes. A
      // stream that only grows while the person reads costs no extra render.
      const statusChanged = this.status !== this._drawnStatus;
      if ((contentChanged && !wasPending) || statusChanged) {
        this._drawnStatus = this.status;
        cx.notify();
      }
      return;
    }

    this.windowStart = Math.max(0, this.blocks.length - FEED_WINDOW);
    this.pinned = true;
    this._drawnStatus = this.status;
    cx.notify();
  }

  /** Persists the current scroll position per terminal in `shared("agent-chat.scrollState")`. */
  saveScrollState() {
    if (checking() || this.demo || !this.terminal) return;
    try {
      const current = shared("agent-chat.scrollState") || {};
      const windowCount = this.readingBlocks
        ? this.readingBlocks.length
        : Math.max(FEED_WINDOW, this.blocks.length - this.windowStart);
      shared("agent-chat.scrollState", {
        ...current,
        [this.terminal]: {
          pinned: Boolean(this.pinned),
          scrollY: this.scrollY || 0,
          scrollFromBottom: this.scrollFromBottom || 0,
          windowCount,
        },
      });
    } catch (_e) {}
  }

  /**
   * Restores saved scroll position once per terminal after blocks arrive.
   * @returns {boolean} true if a non-pinned scroll position was restored.
   */
  restoreScrollState() {
    if (!this.terminal || this.demo || this._restoredScrollFor === this.terminal || this.blocks.length === 0) {
      return false;
    }
    this._restoredScrollFor = this.terminal;
    try {
      const saved = shared("agent-chat.scrollState")?.[this.terminal];
      if (!saved || saved.pinned || (!(saved.scrollFromBottom > 0) && !(saved.scrollY >= 0))) return false;
      const { maxScroll } = this.currentFeedLayout();
      const restoredY = Number.isFinite(saved.scrollY)
        ? saved.scrollY
        : maxScroll - (saved.scrollFromBottom || 0);
      const scrollY = Math.max(0, Math.min(maxScroll, restoredY));
      const scrollFromBottom = Math.max(0, maxScroll - scrollY);
      // Do not restore a frozen reading window when the feed fits on screen or
      // is already at the bottom; otherwise new replies stay hidden with no
      // scroll room to unfreeze.
      if (maxScroll <= 12 || scrollFromBottom <= 12) return false;
      // The frozen window copies the rows: they must hold whole replies.
      this.finishReveal();
      const count = Math.max(FEED_WINDOW, saved.windowCount || FEED_WINDOW);
      this.windowStart = Math.max(0, this.blocks.length - count);
      this.readingStart = this.windowStart;
      this.readingBlocks = cloneBlocks(this.blocks.slice(this.readingStart));
      this.pinned = false;
      this.hasPending = false;
      this._drawnStatus = this.status;
      this.scrollY = scrollY;
      this.scrollFromBottom = scrollFromBottom;
      return true;
    } catch (_e) {
      return false;
    }
  }

  /** Records the current real content height and scrollY before prepending older blocks. */
  beginPrependAnchor() {
    if (this._contentHeight > 0 && !this._pendingPrepend) {
      this._pendingPrepend = {
        prevHeight: this._contentHeight,
        prevScrollY: this.scrollY || 0,
      };
    }
  }

  /**
   * Tracks real rendered height of `#chat-feed-content` so prepending older batches
   * shifts `scrollY` by the exact rendered pixel delta with zero jump.
   * @param {{ width: number, height: number }} size
   * @param {any} cx
   */
  onContentResize(size, cx) {
    const height = Math.round(size.height);
    if (height <= 0 || height === this._contentHeight) return;
    this._contentHeight = height;
    const vh = this._feedHeight > 0 ? this._feedHeight : 600;
    const maxScroll = Math.max(0, height - vh);
    if (this._pendingPrepend) {
      const anchored = applyPrependAnchor(
        this._pendingPrepend.prevScrollY,
        this._pendingPrepend.prevHeight,
        height
      );
      this._pendingPrepend = null;
      this.scrollY = Math.max(0, Math.min(maxScroll, anchored));
      this.scrollFromBottom = Math.max(0, maxScroll - this.scrollY);
      this.saveScrollState();
      cx.notify();
      return;
    }
    if (this.pinned) {
      this.scrollY = maxScroll;
      this.scrollFromBottom = 0;
    } else if (maxScroll === 0) {
      // Content now fits in the viewport, so there is no scroll room left to
      // reach the bottom manually; return to the live tail.
      this.returnToLive(cx, { restoreTerminal: false });
      return;
    } else {
      this.scrollY = Math.max(0, Math.min(maxScroll, this.scrollY || 0));
      this.scrollFromBottom = Math.max(0, maxScroll - this.scrollY);
    }
    cx.notify();
  }

  /**
   * Sets the feed's blocks and precomputes their row facts (see annotateRows),
   * so every place that replaces the feed goes through the same annotation.
   * @param {Array<object>} blocks
   */
  setBlocks(blocks) {
    const previous = this.blocks;
    this.blocks = blocks;
    this.activeDetail = annotateRows(blocks, previous).activeDetail;
  }

  /**
   * Starts or continues revealing the newest reply when its text is new
   * (see paced-reveal.js). The reply is replaced, in a copy of `blocks`, by a
   * copy holding the part shown so far; `revealFull` keeps the whole text.
   * Only while the live tail is drawn: a reader scrolled away sees it whole.
   * @param {Array<object>} blocks the incoming feed (reader-owned objects are not changed)
   * @param {any} cx
   * @returns {Array<object>}
   */
  paceTail(blocks, cx) {
    const index = blocks.findLastIndex((b) => b.type === "assistant");
    const lastUser = blocks.findLastIndex((b) => b.type === "user");
    if (this.demo || !this.pinned || this.readingBlocks || !this._shown || index < 0 || index < lastUser) {
      return this.endReveal(blocks);
    }
    const next = blocks[index];
    // A reveal in progress continues from its position (revealStart).
    const start = revealStart(next, this._reveal, this.blocks);
    if (start === null) return this.endReveal(blocks);
    this._reveal = { ekey: next.ekey, full: next.text, shown: start, original: next };
    const out = blocks.slice();
    out[index] = this.revealCopy(next, start);
    this.scheduleReveal(cx);
    return out;
  }

  /**
   * A reply cut to its first `shown` characters. Its key names the length, so
   * each step rebuilds the row; the Markdown is parsed again by annotateRows.
   * @param {object} block
   * @param {number} shown
   * @returns {object}
   */
  revealCopy(block, shown) {
    return {
      ...block,
      text: block.text.slice(0, shown),
      revealFull: block.text,
      key: `${block.ekey}:reveal${shown}`,
      mdChunks: undefined,
      mdBlocks: undefined,
    };
  }

  /**
   * Stops any reveal; the feed shows every reply in full.
   * @param {Array<object>} blocks
   * @returns {Array<object>} the same blocks
   */
  endReveal(blocks) {
    this._reveal = null;
    return blocks;
  }

  /** Draws the newest reply whole now, when a reveal is under way. */
  finishReveal() {
    const reveal = this._reveal;
    if (!reveal) return;
    this._reveal = null;
    const index = this.blocks.findIndex((b) => b.ekey === reveal.ekey && b.revealFull !== undefined);
    if (index < 0) return;
    const blocks = this.blocks.slice();
    blocks[index] = reveal.original;
    this.setBlocks(blocks);
  }

  /** One reveal step after `REVEAL_STEP_MS`; at most one is pending. */
  scheduleReveal(cx) {
    if (this._revealPending) return;
    this._revealPending = true;
    cx.timer.after(REVEAL_STEP_MS, (cx) => {
      this._revealPending = false;
      this.revealStep(cx);
    });
  }

  /** Shows the next words of the reply being revealed. */
  revealStep(cx) {
    const reveal = this._reveal;
    if (!reveal) return;
    if (!this.pinned || this.readingBlocks || !this._shown) {
      this.finishReveal();
      cx.notify();
      return;
    }
    const index = this.blocks.findIndex((b) => b.ekey === reveal.ekey && b.revealFull === reveal.full);
    if (index < 0) {
      this._reveal = null;
      return;
    }
    reveal.shown = nextRevealLength(reveal.full, reveal.shown);
    const blocks = this.blocks.slice();
    if (reveal.shown >= reveal.full.length) {
      blocks[index] = reveal.original;
      this._reveal = null;
    } else {
      blocks[index] = this.revealCopy(reveal.original, reveal.shown);
    }
    this.setBlocks(blocks);
    cx.notify();
    if (this._reveal) this.scheduleReveal(cx);
  }

  /**
   * Freezes the window the person is reading. From here on, new turns wait
   * in `this.blocks` instead of moving their view.
   * @param {any} cx
   */
  startReading(cx) {
    if (this.readingBlocks) return;
    // The frozen window copies the rows: they must hold whole replies.
    this.finishReveal();
    if (this.pinned) {
      const { maxScroll } = this.currentFeedLayout();
      this.scrollY = maxScroll;
      this.scrollFromBottom = 0;
    }
    this.readingStart = this.windowStart;
    this.readingBlocks = cloneBlocks(this.blocks.slice(this.readingStart));
    this.pinned = false;
    this.hasPending = false;
    this._drawnStatus = this.status;
    this.saveScrollState();
    cx.notify();
  }

  /**
   * The inspection probe (`props.probe`): scrolls on commands and records the
   * sticky pill and prompt rail state the last render computed.
   * @param {any} cx
   */
  startProbe(cx) {
    this._probeOn = true;
    const out = "/tmp/agent-chat-probe.json";
    let written = null;
    cx.spawn(async (cx) => {
      try {
        written = await readTextFile(out);
      } catch (_e) {}
      for (;;) {
        const command = await nextCommand();
        if (command === "file-context") {
          this.takeFileContextRequest(cx);
          continue;
        }
        if (command === "up") this.scrollFeedBy(300, cx);
        else if (command === "up3") this.scrollFeedBy(900, cx);
        else if (command === "down") this.scrollFeedBy(-300, cx);
        else if (command === "top") {
          if (!this.readingBlocks) this.startReading(cx);
          while (this.readingStart > 0) this.loadEarlier(cx);
          const { maxScroll } = this.currentFeedLayout();
          this.scrollY = 0;
          this.scrollFromBottom = maxScroll;
        }
        cx.notify();
        // Two frames: one to lay out the scroll, one with measured rows.
        await new Promise((resolve) => cx.timer.after(400, resolve));
        // writeTextFile replaces only the text it is told is there.
        const reader = {
          app: agentApp(findAgent(this.terminal)),
          kind: this.transcript?.constructor?.name || null,
          path: this.transcript?.path || null,
          lines: this.transcript?.lines ?? null,
          feedSource: this._feedSource || null,
          shown: this._shown,
          windowActive: window()?.active ?? null,
          updating: Boolean(this._updating),
          blocks: this.blocks.length,
          terminal: this.terminal,
        };
        const text = JSON.stringify({ command, ...this._probe, reader }, null, 2);
        try {
          await writeTextFile(out, text, written);
          written = text;
        } catch (_e) {}
      }
    });
  }

  /**
   * Puts older rows, just loaded into the history, above the frozen window.
   * Loading them renumbered every later row (frozen-keys.js), so the frozen
   * rows and what is kept by their key (measured heights, expanded rows, the
   * copied and hovered marks) take their new keys first.
   * @param {Array<object>} added the new rows, in the history's numbering
   */
  prependToReading(added) {
    const rename = shiftedEkeys(this.readingBlocks, added);
    this._keyEpoch = (this._keyEpoch || 0) + 1;
    if (rename.size > 0) {
      const frozenKeys = new Set(this.readingBlocks.map((b) => b.ekey));
      const remapSet = (set) => new Set(remapByEkey(new Map([...set].map((k) => [k, true])), rename, frozenKeys).keys());
      renameRows(this.readingBlocks, rename);
      this._feedRowHeights = remapByEkey(this._feedRowHeights, rename, frozenKeys);
      this.expanded = remapSet(this.expanded);
      this.allFilesShown = remapSet(this.allFilesShown);
      if (this.copiedKey) this.copiedKey = rename.get(this.copiedKey) ?? this.copiedKey;
      if (this.railHover) this.railHover = rename.get(this.railHover) ?? this.railHover;
    }
    this.readingBlocks = cloneBlocks(added).concat(this.readingBlocks);
    this.readingStart = 0;
  }

  /**
   * Adds one batch of older turns above the current window. `beginPrependAnchor`
   * captures the current rendered height so `onContentResize` locks the reading position.
   * @param {any} cx
   */
  loadEarlier(cx) {
    if (!this.readingBlocks) this.startReading(cx);
    if (this.readingBlocks) {
      if (this.readingStart === 0) return;
      this.beginPrependAnchor();
      const start = Math.max(0, this.readingStart - FEED_PAGE);
      const older = cloneBlocks(this.blocks.slice(start, this.readingStart));
      this.readingBlocks = older.concat(this.readingBlocks);
      this.readingStart = start;
    } else {
      if (this.windowStart === 0) return;
      this.beginPrependAnchor();
      this.windowStart = Math.max(0, this.windowStart - FEED_PAGE);
    }
    this.saveScrollState();
    cx.notify();
  }

  /**
   * Returns to the live tail (`scrollFromBottom = 0`).
   * @param {any} cx
   * @param {{restoreTerminal?: boolean}} [options] skip terminal paging when a send is about to start
   */
  returnToLive(cx, { restoreTerminal = true } = {}) {
    this._pendingPrepend = null;
    this.readingBlocks = null;
    this.readingStart = 0;
    this.pinned = true;
    this.scrollFromBottom = 0;
    this.hasPending = false;
    this.windowStart = Math.max(0, this.blocks.length - FEED_WINDOW);
    this._drawnStatus = this.status;
    this.scrollY = this.currentFeedLayout().maxScroll;
    this.saveScrollState();
    if (restoreTerminal && this._cliPageUps > 0 && this.terminal && !this.demo) {
      const count = Math.min(this._cliPageUps, 12);
      const terminal = this.terminal;
      this._cliPageUps = 0;
      cx.spawn(async () => {
        for (let i = 0; i < count; i++) {
          try {
            await hc(["keys", terminal, "pagedown"]);
          } catch (_e) {
            break;
          }
        }
      });
    }
    cx.notify();
  }

  /**
   * Scrolls the prompt named by the sticky pill near the top of the viewport.
   * Freezes the reading window first so the next poll does not snap
   * back to the live tail. A provisional (still sending) prompt only exists
   * at the tail, so clicking its sticky pill just stays live. A prompt from
   * before the rendered window (`beforeWindow`) is not in the frozen rows:
   * the window is first expanded up to it, then scrolled to its new offset.
   * @param {{ block: object, offset: number | null, beforeWindow?: true }} sticky governing prompt from stickyUserForViewport
   * @param {any} cx
   */
  scrollToStickyUser(sticky, cx) {
    if (!sticky?.block) return;
    if (sticky.block?.provisional && this.pinned && !this.readingBlocks) {
      this.returnToLive(cx, { restoreTerminal: false });
      return;
    }
    if (!this.readingBlocks) this.startReading(cx);
    if (!this.readingBlocks) return;
    const sameBlock = (b) =>
      (sticky.block.key && b.key === sticky.block.key) ||
      (sticky.block.ekey && b.ekey === sticky.block.ekey && b.type === "user" && b.text === sticky.block.text);
    let index = this.readingBlocks.findIndex(sameBlock);
    if (index < 0) {
      const sourceIndex = this.blocks.findIndex(sameBlock);
      if (sourceIndex >= this.readingStart) {
        // A prompt that arrived after the window froze (the prompt list shows
        // it): freeze again at the live tail.
        this.returnToLive(cx, { restoreTerminal: false });
        this.startReading(cx);
        if (!this.readingBlocks) return;
        index = this.readingBlocks.findIndex(sameBlock);
      }
      // Above the window: expand it up to the prompt.
      if (index < 0 && sourceIndex >= 0 && sourceIndex < this.readingStart) {
        this._pendingPrepend = null;
        this.readingBlocks = cloneBlocks(this.blocks.slice(sourceIndex, this.readingStart)).concat(this.readingBlocks);
        this.readingStart = sourceIndex;
        index = 0;
      }
    }
    const { maxScroll, rowOffsets } = this.currentFeedLayout();
    const offset = sticky.offset ?? rowOffsets[index];
    if (!Number.isFinite(offset)) return;
    this.scrollY = Math.max(0, Math.min(maxScroll, Math.max(0, offset - STICKY_USER_MARGIN)));
    this.scrollFromBottom = Math.max(0, maxScroll - this.scrollY);
    this.saveScrollState();
    cx.notify();
  }

  /**
   * Queries the underlying CLI harness for older scrollback lines using native
   * `pageup` keys + expanded `hc read --lines`, then prepends newly discovered blocks.
   * @param {any} cx
   */
  fetchEarlierFromCli(cx) {
    if (this._cliFetching || this._cliExhausted || this.demo || !this.terminal || this.hasFrozenGenerations()) return;
    // OpenCode is full screen: it has no scrollback, and paging keys would act
    // on whatever it shows (a picker moves its selection).
    if (agentApp(findAgent(this.terminal)) === "opencode") {
      this._cliExhausted = true;
      cx.notify();
      return;
    }
    const terminal = this.terminal;
    const switchGen = this._switchGen;
    this._cliFetching = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await hc(["keys", terminal, "pageup"]).catch(() => {});
        this._cliPageUps = (this._cliPageUps || 0) + 1;
        await new Promise((resolve) => cx.timer.after(180, resolve));
        if (switchGen !== this._switchGen || this.terminal !== terminal) return;

        const nextLines = Math.min(4000, (this._cliLines || 0) + 80);
        const res = await hc(["read", terminal, "--lines", String(nextLines), "--json"]);
        if (switchGen !== this._switchGen || this.terminal !== terminal) return;
        if (res.code !== 0 || !res.stdout) {
          this._cliExhausted = true;
          return;
        }

        const data = JSON.parse(res.stdout);
        const parsed = parseConversation(data.text || "");
        // Earlier rows are merged with the drawn ones and cached: they must be
        // whole, and a reveal may have started while the scrollback was read.
        this.finishReveal();
        const { merged, addedCount } = prependEarlierBlocks(parsed, this.blocks);
        this._cliLines = nextLines;
        this.rawText = data.text || this.rawText;
        this.rawHistoryCache.set(terminal, this.rawText);

        if (addedCount > 0) {
          if (!this.readingBlocks) this.startReading(cx);
          this.beginPrependAnchor();
          const keyed = assignKeys(merged.map((b) => ({ ...b })), this.blocks);
          this.historyCache.set(terminal, keyed);
          this.setBlocks(keyed);
          if (this.readingBlocks) {
            this.prependToReading(keyed.slice(0, addedCount));
          } else {
            this.windowStart = 0;
          }
          this._blockKeys = keyed.map((b) => b.key).join(",");
          this._signature = `${this.status}|${this._blockKeys}`;
          this.saveScrollState();
        } else {
          this._cliExhausted = true;
        }
      } catch (_err) {
        // Leave existing feed intact on transient read error.
      } finally {
        if (switchGen === this._switchGen) {
          this._cliFetching = false;
          cx.notify();
        }
      }
    });
  }

  /**
   * Loads an older batch from the active transcript reader (JSONL tail or OpenCode SQLite)
   * and prepends the newly discovered blocks above the current frozen window.
   * @param {any} cx
   */
  fetchEarlierFromTranscript(cx, { untilPrompt = false } = {}) {
    if (
      this._transcriptFetching ||
      !this.transcript?.hasEarlier ||
      typeof this.transcript.loadEarlier !== "function" ||
      this.demo ||
      this.hasFrozenGenerations()
    ) {
      return;
    }
    const terminal = this.terminal;
    const switchGen = this._switchGen;
    const transcript = this.transcript;
    this._transcriptFetching = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        // Looking for a prompt reads bigger batches: each batch re-reads every
        // loaded record, so few large ones beat many small ones.
        const batch = untilPrompt ? (transcript instanceof OpenCodeTranscript ? 60 : PROMPT_SEARCH_BATCH_LINES) : undefined;
        let res = await transcript.loadEarlier(batch);
        // Looking for a prompt: keep reading batches until the rows added
        // above hold one, and draw them once.
        const addsPrompt = (r) =>
          r.blocks.slice(0, Math.max(0, r.blocks.length - this.blocks.length)).some((b) => b?.type === "user" && stickyUserLabel(b));
        for (
          let loads = 1;
          untilPrompt && res?.changed && Array.isArray(res.blocks) && transcript.hasEarlier && loads < PROMPT_SEARCH_LOADS && !addsPrompt(res);
          loads++
        ) {
          const next = await transcript.loadEarlier(batch);
          if (!next?.changed) break;
          res = next;
        }
        if (switchGen !== this._switchGen || this.terminal !== terminal || this.transcript !== transcript) return;
        if (res?.changed && Array.isArray(res.blocks)) {
          if (!this.readingBlocks) this.startReading(cx);
          this.beginPrependAnchor();
          const keyed = assignKeys(res.blocks.map((b) => ({ ...b })), this.blocks);
          const addedCount = Math.max(0, keyed.length - this.blocks.length);
          this.historyCache.set(terminal, keyed);
          this.setBlocks(keyed);
          if (this.readingBlocks && addedCount > 0) {
            this.prependToReading(keyed.slice(0, addedCount));
          }
          this._blockKeys = keyed.map((b) => b.key).join(",");
          this._signature = `${this.status}|${this._blockKeys}`;
          this.saveScrollState();
        }
      } catch (_err) {
        // Keep current transcript window intact on transient read error.
      } finally {
        if (switchGen === this._switchGen) {
          this._transcriptFetching = false;
          cx.notify();
        }
      }
    });
  }

  /**
   * Computes current feed layout metrics for the visible batch.
   * @returns {{ visible: Array<object>, start: number, totalHeight: number, maxScroll: number }}
   */
  currentFeedLayout() {
    const frozen = this.readingBlocks;
    const start = frozen ? this.readingStart : this.windowStart;
    const visible = frozen || [
      ...this.blocks.slice(this.windowStart),
      ...this.currentPendingMessages().map(({ row }) => row),
    ];
    const vh = this._feedHeight > 0 ? this._feedHeight : 600;
    const colW = Math.min(COLUMN, this._feedWidth > 0 ? this._feedWidth : COLUMN);
    const canFetchTranscript =
      Boolean(this.transcript?.hasEarlier) && !this.demo && !this.hasFrozenGenerations();
    // Live switch notices before a session exists are not screen history.
    const onlyNotices = this.blocks.every((block) => block.type === "notice");
    const canFetchCli =
      !this.transcript?.path &&
      !this.transcript?.sessionId &&
      !this._cliExhausted &&
      !this.demo &&
      !onlyNotices &&
      !this.hasFrozenGenerations();
    const hasLoadEarlier = start > 0 || canFetchTranscript || canFetchCli;
    const est = computeFeedLayout(visible, this.expanded, vh, hasLoadEarlier, colW);
    const totalHeight = this._contentHeight > 0 ? this._contentHeight : est.totalHeight;
    const maxScroll = Math.max(0, totalHeight - vh);
    // Scroll positions are real pixels (measured content height); the
    // estimated offsets are not. Rescaling reduces drift when jumping to a
    // prompt that has just been added to the window and has no measured offset.
    const rowOffsets =
      this._contentHeight > 0 ? rescaleRowOffsets(est.rowOffsets, est.contentHeight, this._contentHeight) : est.rowOffsets;
    return { visible, start, totalHeight, maxScroll, rowOffsets };
  }

  /**
   * Scrolls the feed by `deltaUpPx` (positive = up into history, negative = down toward live tail).
   * Automatically lazy-loads older batches near the top and re-pins near the bottom.
   * @param {number} deltaUpPx
   * @param {any} cx
   */
  scrollFeedBy(deltaUpPx, cx) {
    if (!deltaUpPx) return;
    const { start, maxScroll } = this.currentFeedLayout();
    const canLoadEarlier =
      start > 0 ||
      Boolean(this.transcript?.hasEarlier) ||
      (!this.transcript?.path && !this.transcript?.sessionId && !this._cliExhausted && !this.demo);
    // Scrolling up on a feed that fits in the viewport with no earlier batches
    // must not freeze the reading window, or new replies will queue off-screen
    // with no scroll room to unpin.
    if (deltaUpPx > 0 && maxScroll === 0 && !canLoadEarlier) return;
    if (deltaUpPx > 0 && !this.readingBlocks) {
      this.startReading(cx);
    }
    const nextY = Math.max(0, Math.min(maxScroll, (this.scrollY || 0) - deltaUpPx));
    this.scrollY = nextY;
    this.scrollFromBottom = Math.max(0, maxScroll - nextY);

    if (deltaUpPx > 0 && nextY <= 48) {
      if (start > 0) {
        this.loadEarlier(cx);
        return;
      }
      if (this.transcript?.hasEarlier) {
        this.fetchEarlierFromTranscript(cx);
        return;
      }
      if (!this.transcript?.path && !this.transcript?.sessionId && !this._cliExhausted && !this.demo) {
        this.fetchEarlierFromCli(cx);
        return;
      }
    }
    if (deltaUpPx < 0 && maxScroll - nextY <= 8) {
      this.returnToLive(cx);
      return;
    }
    this.saveScrollState();
    cx.notify();
  }

  /**
   * Handles PageUp / PageDown scrolling and lazy batch discovery.
   * @param {1 | -1} direction 1 = PageUp, -1 = PageDown
   * @param {any} cx
   */
  pageScroll(direction, cx) {
    if (this.blocks.length === 0) return;
    const step = Math.max(200, (this._feedHeight > 0 ? this._feedHeight : 560) - 64);
    const { start } = this.currentFeedLayout();
    if (direction > 0 && (this.scrollY || 0) <= step) {
      if (start > 0) {
        if (!this.readingBlocks) this.startReading(cx);
        this.loadEarlier(cx);
      } else if (this.transcript?.hasEarlier) {
        if (!this.readingBlocks) this.startReading(cx);
        this.fetchEarlierFromTranscript(cx);
      } else if (!this.transcript?.path && !this.transcript?.sessionId && !this._cliExhausted && !this.demo) {
        if (!this.readingBlocks) this.startReading(cx);
        this.fetchEarlierFromCli(cx);
      }
    }
    this.scrollFeedBy(direction * step, cx);
  }

  /**
   * Handles direct keydown events for PageUp/PageDown/Home/End.
   * @param {any} event
   * @param {any} cx
   */
  handleKeyDown(event, cx) {
    const key = String(event?.keystroke || event?.key || "").toLowerCase();
    if (key === "escape" && this.contextMenu) {
      this.closeContextMenu(cx);
      cx.stop_propagation?.();
    } else if (key === "escape" && this.diffView) {
      this.diffView = null;
      cx.notify();
      cx.stop_propagation?.();
    } else if (key === "escape" && this.handoffView) {
      this.handoffView = null;
      cx.notify();
      cx.stop_propagation?.();
    } else if (key === "pageup") {
      this.pageScroll(1, cx);
      cx.stop_propagation?.();
    } else if (key === "pagedown") {
      this.pageScroll(-1, cx);
      cx.stop_propagation?.();
    } else if (key === "home") {
      if (!this.readingBlocks) this.startReading(cx);
      while (this.readingStart > 0) this.loadEarlier(cx);
      const { maxScroll } = this.currentFeedLayout();
      this.scrollY = 0;
      this.scrollFromBottom = maxScroll;
      this.saveScrollState();
      cx.notify();
      cx.stop_propagation?.();
    } else if (key === "end") {
      this.returnToLive(cx);
      cx.stop_propagation?.();
    }
  }

  /**
   * Wheel over the feed: positive delta scrolls UP into history, negative scrolls DOWN.
   * @param {any} e
   * @param {any} cx
   */
  onFeedWheel(e, cx) {
    const dy =
      e?.delta?.y !== 0 && e?.delta?.y !== undefined
        ? e.delta.y
        : e?.delta_lines?.y
          ? e.delta_lines.y * 24
          : 0;
    if (!dy) return;
    if (this.contextMenu) this.closeContextMenu(cx);
    this.scrollFeedBy(dy, cx);
  }

  /**
   * Tracks viewport dimensions so scroll bounds and PageUp/PageDown steps match the pane.
   * @param {{ width: number, height: number }} size
   * @param {any} cx
   */
  onFeedResize(size, cx) {
    const width = Math.round(size.width);
    const height = Math.round(size.height);
    if (width === this._feedWidth && height === this._feedHeight) return;
    this._feedWidth = width;
    this._feedHeight = height;
    const nextMax = this.currentFeedLayout().maxScroll;
    if (this.pinned) {
      this.scrollY = nextMax;
      this.scrollFromBottom = 0;
    } else {
      this.scrollY = Math.max(0, Math.min(nextMax, this.scrollY || 0));
      this.scrollFromBottom = Math.max(0, nextMax - this.scrollY);
      this.saveScrollState();
    }
    cx.notify();
  }

  /**
   * Tracks rendered row heights for prompt visibility, including when one row
   * grows and another shrinks without changing the overall content height.
   * @param {string} key stable row identity
   * @returns {(size: {height: number}, cx: any) => void} size observer for the current session
   */
  observeFeedRow(key) {
    const generation = this._switchGen;
    return ({ height }, cx) => {
      if (generation !== this._switchGen || this._feedRowHeights.get(key) === height) return;
      this._feedRowHeights.set(key, height);
      cx.notify();
    };
  }

  /**
   * Keeps the floating picker anchored above the composer when it grows or
   * shrinks (attachments, approvals, wrapped context). No layout is reserved
   * for it, so only the stored height changes.
   * @param {{ height: number }} size
   * @param {any} cx
   */
  onComposerResize(size, cx) {
    const height = Math.round(size.height);
    if (height === this._composerHeight) return;
    this._composerHeight = height;
    if (this.pickerOpen || this.modelMenuOpen || this.sessionMenuOpen) cx.notify();
  }

  /**
   * Sets this.notice to an error message and clears it after 4000 ms.
   * @param {any} err
   * @param {any} cx
   */
  flashNotice(err, cx) {
    this.notice = err instanceof Error ? err.message : String(err);
    cx.timer.after(4000, (cx) => {
      this.notice = null;
      cx.notify();
    });
  }

  /** Numbers of the attachments in the current draft. */
  composerAttachments() {
    return attachmentsIn(this.input.value(), this.attachments);
  }

  /** Releases attachments once the draft, queue, and in-flight sends stop using them. */
  pruneAttachments() {
    const texts = [this.input.value() || "", ...Array.from(this._sendingTexts, (send) => send.text)];
    for (const [n, entry] of this.attachments) {
      if (!texts.some((text) => text.includes(attachmentMarker(n, entry.kind)))) this.attachments.delete(n);
    }
  }

  /** Adds removable tokens at the cursor and keeps their paths until send. */
  stageAttachment(entry) {
    const n = this.registerAttachment(entry);
    const text = attachmentMarker(n, entry.kind);
    this.input.replace_with_token({ id: `attachment-${n}-${Date.now()}`, text, label: entry.name || text });
    return n;
  }

  /** Reserves an attachment number in the local composer. */
  registerAttachment(entry) {
    const n = nextAttachmentNumber(this.attachments);
    this.attachments.set(n, entry);
    return n;
  }

  /** Opens the system picker and adds the selection to this agent's draft. */
  chooseAttachments(cx) {
    if (this.demo || (!this.terminal && !this.agnostic) || this.screenChoice() || this.pickingAttachments) return;
    const switchGen = this._switchGen;
    this.pickingAttachments = true;
    cx.spawn(async (cx) => {
      try {
        const files = await pickFiles({ prompt: "Attach", multiple: true });
        if (!files?.length || switchGen !== this._switchGen) return;
        this.pruneAttachments();
        for (const path of files) {
          const name = path.split(/[\\/]/).at(-1);
          const isImage = /\.(?:png|jpe?g|gif|webp)$/i.test(name) && !/[\x00-\x1f\x7f]/.test(path);
          this.stageAttachment({ path, name, kind: isImage ? "Image" : "File" });
        }
        cx.notify();
      } catch (err) {
        this.flashNotice(err, cx);
        cx.notify();
      } finally {
        this.pickingAttachments = false;
      }
    });
  }

  /** Keeps a clipboard image at the cursor while it is saved to disk. */
  pasteImage(cx) {
    // An agnostic chat has no terminal until its first prompt spawns a harness.
    if (this.demo || (!this.terminal && !this.agnostic) || this.screenChoice()) return;
    this.pruneAttachments();
    const entry = { kind: "Image", path: this.saveClipboardImage() };
    const n = this.stageAttachment(entry);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        entry.path = await entry.path;
      } catch (err) {
        if (this.attachments.get(n) === entry) this.removeAttachment(n, cx);
        this.flashNotice(err, cx);
        cx.notify();
      }
    });
  }

  /** Writes the clipboard's image to a file of its own, and returns the path. */
  async saveClipboardImage() {
    const dir = (await exec("mktemp", ["-d", "/tmp/agent-chat-image.XXXXXX"])).stdout.trim();
    const res = await exec("osascript", ["-e", CLIPBOARD_SCRIPT, `${dir}/image.png`]);
    if (res.code !== 0) throw new Error("The clipboard holds no image");
    return res.stdout.trim();
  }

  /** Removes the attachment token and releases any unused attachment. */
  removeAttachment(n, cx) {
    const entry = this.attachments.get(n);
    if (!entry) return;
    this.input.set_value(removeAttachmentMarker(this.input.value(), n, entry.kind));
    this.pruneAttachments();
    cx.notify();
  }

  /** Transfers the draft's files to the agent's machine and submits the message. */
  async sendAttachmentsToTerminal(text, terminal, cx, attachments, onSubmit, contextSuffix) {
    if (findAgent(terminal)?.status === "blocked" || (this.status === "blocked" && terminal === this.terminal)) {
      throw new Error("Answer the agent's prompt before sending attachments");
    }
    const send = { text };
    if (attachments === this.attachments) this._sendingTexts.add(send);
    try {
      await deliverMessage({
        text,
        contextSuffix,
        attachments,
        onSubmit,
        put: async (n) => {
          const file = await attachments.get(n).path;
          const { path } = JSON.parse((await hcOrThrow(["put", terminal, file, "--json"])).stdout);
          if (typeof path !== "string" || !path) throw new Error("The file transfer returned no path");
          return path;
        },
        paste: async (chunk) => {
          const { rows, cols } = JSON.parse((await hcOrThrow(["get", terminal, "--json"])).stdout);
          const res = await exec("expect", [`${appHome()}/mods/agent-chat/paste.exp`, terminal, String(rows), String(cols), chunk]);
          if (res.code !== 0) throw new Error("Could not paste into the agent's terminal");
        },
        read: () => this.readLiveScreen(terminal),
        keys: (keys) => hcOrThrow(["keys", terminal, ...keys]),
        wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
        idle: () => ["idle", "done"].includes(findAgent(terminal)?.status),
      });
    } finally {
      this._sendingTexts.delete(send);
    }
  }

  /**
   * Sends text to the given terminal, running `hc send` on the target machine
   * when remote so `hc` does not wrap the message in `<hc from="…/ppid:…">`,
   * and stripping `HC_TERMINAL_ID` locally so it does not tag the send with
   * this pane's terminal either.
   */
  async sendTextToTerminal(text, {
    reply = false,
    terminal = this.terminal,
    cx = null,
    attachments = this.attachments,
    pending = null,
    contextSuffix = "",
  } = {}) {
    let force = reply && terminal === this.terminal && this.status === "blocked";
    if (reply && !force && findAgent(terminal)?.status === "blocked") {
      // The badge can show done while hc still requires --force for a prose
      // reply. Read again before bypassing hc's guard in case a dialog opened.
      const screen = await this.readLiveScreen(terminal);
      const hasPendingQuestion = terminal === this.terminal && Boolean(this.pendingQuestion());
      if (resolveReportedStatus("blocked", screen, hasPendingQuestion) !== "done") {
        throw new Error("Answer the agent's prompt before sending a message");
      }
      force = true;
    }
    if (this.openCodeAttaching.has(terminal)) throw new Error("OpenCode is switching model, try again in a moment");
    if (this.sessionSwitching.has(terminal)) throw new Error("Finish the session change in the terminal first");
    // A plain message must not land inside one still being typed.
    if (this._sendingAttachments) throw new Error("Still attaching files, try again in a moment");
    if (cx && attachmentsIn(text, attachments).length) {
      this._sendingAttachments = true;
      try {
        await this.sendAttachmentsToTerminal(text, terminal, cx, attachments, (prompt) => {
          if (pending) pending.expected = submittedPrompt(prompt);
        }, contextSuffix);
      } finally {
        this._sendingAttachments = false;
      }
      return;
    }
    text += contextSuffix;
    const machine = terminalMachine(terminal);
    const localAddr = terminalLocalAddress(terminal);
    const args = ["send", ...(force ? ["--force"] : []), "--", localAddr, text];
    const wait = (ms) => new Promise((resolve) => (cx ? cx.timer.after(ms, resolve) : setTimeout(resolve, ms)));
    if (!machine) {
      // Strip HC_TERMINAL_ID so `hc` does not tag a panel send as an
      // inter-agent message from this pane's terminal (`<hc from="tX">`):
      // the typed text then arrives plain or with the local ppid tag, and
      // the sticky pill/feed do not credit it to another terminal.
      const res = await sendWhenSettled({ send: () => exec("env", ["-u", "HC_TERMINAL_ID", "hc", ...args]), wait });
      if (res.code !== 0) {
        throw new Error((res.stderr || res.stdout || "").trim() || `hc send failed (${res.code})`);
      }
    } else {
      const res = await sendWhenSettled({ send: () => exec("hc", args, { on: machine }), wait });
      if (res.code !== 0) {
        throw new Error((res.stderr || res.stdout || "").trim() || `hc ${args[0]} failed (${res.code})`);
      }
    }
    if (cx && (text.length >= 100 || text.includes("\n"))) {
      try {
        await ensureSubmitted({
          text,
          read: () => this.readLiveScreen(terminal),
          press: (key) => hcOrThrow(["keys", terminal, key]),
          wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
          isPending: () => !pending || this.currentPendingMessages(terminal).includes(pending),
          isChoice: () => this.terminal === terminal && Boolean(this.screenChoice()),
        });
      } catch (_e) {}
    }
  }

  /** Loads persisted send mode ("steer" | "queue") for a terminal, defaulting to "steer". */
  loadSendMode(terminal = this.terminal) {
    if (checking()) return "steer";
    try {
      const modes = shared("agent-chat.sendModes");
      if (terminal && modes && typeof modes === "object" && !Array.isArray(modes)) {
        const saved = modes[terminal];
        if (saved === "queue" || saved === "steer") return saved;
      }
      return shared("agent-chat.sendMode") === "queue" ? "queue" : "steer";
    } catch (_e) {
      return "steer";
    }
  }

  /** Toggles between "steer" (send immediately while working) and "queue" (hold until idle). */
  toggleSendMode(cx) {
    this.sendMode = this.sendMode === "queue" ? "steer" : "queue";
    try {
      const prev = shared("agent-chat.sendModes");
      const next = prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev } : {};
      if (this.terminal) next[this.terminal] = this.sendMode;
      setShared("agent-chat.sendModes", next);
    } catch (_e) {}
    cx.notify();
  }

  /** Keys the persisted queue to the terminal's incarnation so reused addresses stay separate. */
  queueKey(terminal = this.terminal) {
    const term = terminals().find((entry) => entry.address === terminal);
    return term ? `agent-chat.queue.${JSON.stringify([terminal, term.created_ms ?? null])}` : null;
  }

  /** Reads the canonical queue from Herdr so every panel sees the same entries. */
  readQueue(key) {
    if (!key) return [];
    const messages = shared(key);
    return Array.isArray(messages) ? messages : [];
  }

  /** Returns queued messages for the current terminal. */
  currentQueue() {
    return this.readQueue(this.queueKey());
  }

  /** Updates a queued entry by id after asynchronous work, preserving other edits to the queue. */
  replaceQueuedMessage(key, id, replacement) {
    const messages = this.readQueue(key);
    const index = messages.findIndex((entry) => entry.id === id);
    if (index === -1) return;
    messages.splice(index, 1, ...replacement);
    setShared(key, messages);
  }

  /** Saves the queue before clearing the composer, even if a clipboard image is still being saved. */
  enqueueMessage(text, cx) {
    const key = this.queueKey();
    if (!key) {
      this.flashNotice("Wait for the terminal to reconnect before queueing", cx);
      cx.notify();
      return;
    }
    const id = `${Date.now()}-${Math.random()}`;
    const attachments = snapshotQueuedAttachments(text, this.attachments);
    const message = {
      id,
      text,
      context: this.draftContext,
      attachments: attachments.map((file) => ({ ...file, path: typeof file.path === "string" ? file.path : null })),
    };
    setShared(key, [...this.readQueue(key), message]);
    this.draftContext = [];
    this.input.set_value("");
    this.pruneAttachments();
    cx.notify();
    if (message.attachments.some((file) => !file.path)) {
      this._preparingQueuedMessages.add(id);
      cx.spawn(async (cx) => {
        try {
          const paths = await Promise.allSettled(attachments.map((file) => file.path));
          message.attachments = message.attachments.map((file, index) => ({
            ...file, path: paths[index].status === "fulfilled" ? paths[index].value : null,
          }));
          this.replaceQueuedMessage(key, id, [message]);
          const failure = paths.find((path) => path.status === "rejected");
          if (failure) this.flashNotice(failure.reason, cx);
        } finally {
          this._preparingQueuedMessages.delete(id);
          cx.notify();
        }
      });
    }
  }

  /** Returns local sends still waiting for a corresponding terminal turn. */
  currentPendingMessages(terminal = this.terminal) {
    return this.pendingMessages.get(terminal) || [];
  }

  /** Places a provisional user row at the tail while the real send runs. */
  addPendingMessage(terminal, text, cx, { withAttachments, follow }) {
    // Native session commands can change the screen without recording a user turn.
    if (!withAttachments && /^\/(?:model|models|effort|new|resume|sessions|clear|compact|help)(?:\s|$)/i.test(text)) return null;
    const key = `pending-user-${++this._pendingMessageId}`;
    const row = { type: "user", key, ekey: key, text, provisional: "Sending…" };
    annotateRows([row]);
    const entry = {
      row,
      expected: withAttachments ? null : submittedPrompt(text),
    };
    this.pendingMessages.set(terminal, [...this.currentPendingMessages(terminal), entry]);
    if (follow) {
      this._restoredScrollFor = terminal;
      this.returnToLive(cx, { restoreTerminal: false });
    } else if (!this.pinned) {
      this.hasPending = true;
    }
    cx.notify();
    return entry;
  }

  /** Shows a sent bubble as delivered and starts watching it settle. */
  markDelivered(terminal, pending) {
    if (!pending) return;
    pending.row.provisional = "Awaiting terminal…";
    const blocks = terminal === this.terminal ? this.activeBlocks || this.blocks : this.historyCache.get(terminal);
    markPendingDelivered(pending, blocks || [], Date.now());
  }

  /**
   * Drops delivered bubbles the turn diff missed (see settlePendingMessages).
   * @returns {boolean} true when a bubble was dropped
   */
  settlePending(blocks = this.activeBlocks || this.blocks) {
    const entries = this.currentPendingMessages();
    if (!entries.length) return false;
    const remaining = settlePendingMessages(entries, { blocks, status: this.status, now: Date.now() });
    if (remaining.length === entries.length) return false;
    for (const entry of entries) {
      if (!remaining.includes(entry)) this.expanded.delete(entry.row.ekey);
    }
    if (remaining.length) this.pendingMessages.set(this.terminal, remaining);
    else this.pendingMessages.delete(this.terminal);
    return true;
  }

  /** Removes a failed provisional send without changing the recorded transcript. */
  removePendingMessage(terminal, entry) {
    if (!entry) return;
    this.expanded.delete(entry.row.ekey);
    const remaining = this.pendingMessages.get(terminal)?.filter((message) => message !== entry);
    if (remaining?.length) this.pendingMessages.set(terminal, remaining);
    else this.pendingMessages.delete(terminal);
  }

  /** Replaces provisional rows when matching new user turns arrive. */
  reconcilePendingMessages(blocks) {
    const entries = this.currentPendingMessages();
    if (!entries.length) return false;
    // `hc send` may tag this panel's own sends with the pane's terminal (the
    // target, or the host it was split from) instead of a local ppid tag, so
    // those identities confirm a pending send; other terminals do not.
    const ownSenders = [this.terminal, this.hostTerminal];
    const remaining = acknowledgePendingMessages(
      entries,
      newUserTurns(this.activeBlocks || this.blocks, blocks),
      ownSenders
    );
    if (remaining.length !== entries.length) {
      for (const entry of entries) {
        if (!remaining.includes(entry)) this.expanded.delete(entry.row.ekey);
      }
      if (remaining.length) this.pendingMessages.set(this.terminal, remaining);
      else this.pendingMessages.delete(this.terminal);
    }
    return this.settlePending(blocks) || remaining.length !== entries.length;
  }

  /** Removes a queued message from persisted storage. */
  removeQueued(id, cx) {
    if (id === this._activeQueuedMessageId) return;
    this.replaceQueuedMessage(this.queueKey(), id, []);
    cx.notify();
  }

  /** Pulls a saved message into the draft, allocating fresh attachment markers. */
  editQueued(id, cx) {
    if (id === this._activeQueuedMessageId) return;
    const key = this.queueKey();
    const message = this.readQueue(key).find((entry) => entry.id === id);
    if (!message) return;
    const text = restoreQueuedText(message, (file) => this.registerAttachment(file));
    const existing = this.input.value() || "";
    this.input.set_value(existing ? `${text}\n${existing}` : text);
    this.draftContext = [...(message.context ?? []), ...this.draftContext];
    this.replaceQueuedMessage(key, id, []);
    if (message.attachments.some((file) => !file.path)) {
      this.flashNotice("Attach the missing files again before sending", cx);
    }
    cx.notify();
  }

  /** Claims and sends a saved queue entry. Manual sends may retry a reported failure. */
  dispatchQueued(id, cx, { steer = false } = {}) {
    const terminal = this.terminal;
    if (this._activeQueuedMessageId || this._sendingAttachments || this.screenChoice()) return;
    if (this.openCodeAttaching.has(terminal) || this.sessionSwitching.has(terminal)) return;
    const key = this.queueKey();
    const queue = this.readQueue(key);
    if (queue.some((entry) => entry.sending)) return;
    const message = queue.find((entry) => entry.id === id);
    if (!message || (!steer && message.failed) || message.attachments.some((file) => !file.path)) return;

    // Persist the claim before contacting the terminal. A reload leaves an entry for review.
    this.replaceQueuedMessage(key, id, [{ ...message, sending: true }]);
    this._activeQueuedMessageId = id;
    const { text } = message;
    const contextSuffix = this.formatContext(message.context);
    const prompt = text + contextSuffix;
    const attachments = new Map(message.attachments.map((file) => [file.number, file]));
    const promote = steer && this.status === "working" && !attachments.size;
    const pending = this.addPendingMessage(terminal, prompt, cx, { withAttachments: attachments.size > 0, follow: steer });
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const agent = findAgent(terminal);
        if (this.queueKey(terminal) !== key || !agent) throw new Error("The queued message's agent is unavailable");
        if (!steer && !["idle", "done"].includes(agent.status)) {
          this.replaceQueuedMessage(key, id, [message]);
          this.removePendingMessage(terminal, pending);
          return;
        }
        await this.sendTextToTerminal(text, { terminal, cx, attachments, reply: steer, pending, contextSuffix });
        this.replaceQueuedMessage(key, id, []);
        this.markDelivered(terminal, pending);
        if (promote) await this.steerSent(terminal, prompt, cx);
        if (this.terminal === terminal) {
          if (this.pinned && this._cliPageUps > 0) this.returnToLive(cx);
          await this.update(cx);
        }
      } catch (err) {
        this.removePendingMessage(terminal, pending);
        this.replaceQueuedMessage(key, id, [{ ...message, failed: true }]);
        this.flashNotice(err, cx);
      } finally {
        this._activeQueuedMessageId = null;
        cx.notify();
      }
    });
  }

  /** Dispatches the next queued message once the agent is ready for another turn. */
  drainQueue(cx) {
    if (this.demo || this._activeQueuedMessageId || !["idle", "done"].includes(this.status)) return;
    if (!["idle", "done"].includes(findAgent(this.terminal)?.status)) return;
    const [next] = this.currentQueue();
    if (next) this.dispatchQueued(next.id, cx);
  }

  /** Shows the submitted draft immediately and restores it on delivery failure. */
  send(cx) {
    const draft = this.input.value() || "";
    const val = draft.trim();
    if (this.demo || (!this.terminal && !this.agnostic) || this.screenChoice() || !val) return;
    if (this.pendingSwitch) {
      this.flashNotice("A harness switch is waiting. Cancel it or choose Stop & switch.", cx);
      cx.notify();
      return;
    }
    const targetMachine = this.conversation?.machine ?? terminalMachine(this.terminal) ?? this.machine ?? null;
    if (this.draftContext.some((entry) => typeof entry !== "string" && entry.on !== targetMachine)) {
      this.flashNotice("Remove file references from another machine before sending", cx);
      cx.notify();
      return;
    }
    if (this.agnostic && !this.stagedSelection) {
      this.flashNotice("Choose a model before sending", cx);
      cx.notify();
      return;
    }
    const switchingHarness = Boolean(
      this.terminal &&
        this.stagedSelection?.harness &&
        normalizeHarnessId(this.stagedSelection.harness) !== this.activeHarness()
    );
    if (this.terminal && this.status === "working" && this.sendMode === "queue" && !switchingHarness) {
      this.enqueueMessage(val, cx);
      return;
    }
    if (this.shouldRoutePrompt()) {
      const selection = this.stagedSelection;
      const context = [...this.draftContext];
      const contextSuffix = this.formatContext(context);
      const attachmentSend = attachmentsIn(val, this.attachments).length ? { text: val } : null;
      if (attachmentSend) this._sendingTexts.add(attachmentSend);
      this.draftContext = [];
      this.input.set_value("");
      cx.notify();
      this.runRoutedPrompt(
        {
          selection,
          prompt: val,
          context,
          contextSuffix,
          draft,
          attachmentSend,
          skipBusyWait: false,
        },
        cx
      );
      return;
    }
    if (this.status === "working" && this.sendMode === "queue") {
      this.enqueueMessage(val, cx);
      return;
    }
    const terminal = this.terminal;
    const context = this.draftContext;
    const contextSuffix = this.formatContext(context);
    const prompt = val + contextSuffix;
    const attachmentSend = attachmentsIn(val, this.attachments).length ? { text: val } : null;
    const promote = this.status === "working" && this.sendMode === "steer" && !attachmentSend;
    // Keep the files referenced before clearing the draft and scheduling delivery.
    if (attachmentSend) this._sendingTexts.add(attachmentSend);
    this.draftContext = [];
    this.input.set_value("");
    const pending = this.addPendingMessage(terminal, prompt, cx, { withAttachments: Boolean(attachmentSend), follow: true });
    cx.notify();
    cx.spawn(async (cx) => {
      let delivered = false;
      try {
        await this.sendTextToTerminal(val, { terminal, cx, reply: true, pending, contextSuffix });
        delivered = true;
        this.markDelivered(terminal, pending);
        if (promote) await this.steerSent(terminal, prompt, cx);
        if (this.terminal === terminal) {
          if (this.pinned && this._cliPageUps > 0) this.returnToLive(cx);
          await this.update(cx);
        }
      } catch (err) {
        if (!delivered) {
          this.removePendingMessage(terminal, pending);
          this.draftContext = [...context, ...this.draftContext];
          const current = this.input.value() || "";
          this.input.set_value(current ? `${draft}\n${current}` : draft);
        }
        this.flashNotice(err, cx);
      } finally {
        if (attachmentSend) this._sendingTexts.delete(attachmentSend);
        if (delivered) this.pruneAttachments();
        cx.notify();
      }
    });
  }

  /** Routes prompts through the unified picker/router when a staged selection applies. */
  shouldRoutePrompt() {
    return this.unifiedPickerEnabled() && (this.agnostic || Boolean(this.stagedSelection));
  }

  /** Human label for a selection's harness. */
  selectionHarnessLabel(selection) {
    const harness = normalizeHarnessId(selection?.harness);
    return (
      getHarness(harness)?.label ||
      selection?.harnessLabel ||
      harness ||
      "Harness"
    );
  }

  /** The live harness/model selection derived from the active generation or terminal. */
  liveUnifiedSelection() {
    if (this.demo) {
      return {
        harness: "claude-code",
        modelId: "claude-opus-5-5",
        modelLabel: "Claude Opus 5.5",
        providerID: null,
        providerName: "Claude Code",
        harnessLabel: "Claude Code",
        effort: "high",
      };
    }
    if (!this.terminal) return null;
    const info = this.currentModelInfo();
    const harness = this.activeHarness() || normalizeHarnessId(agentApp(findAgent(this.terminal)) || "");
    const gen = activeGenerationOf(this.conversation);
    let entry = null;
    if (info.model) {
      const want = String(info.model).toLowerCase();
      entry =
        (this.catalog?.entries || []).find((candidate) => {
          if (normalizeHarnessId(candidate.harness) !== normalizeHarnessId(harness)) return false;
          const label = String(candidate.label || "").toLowerCase();
          const id = String(candidate.id || "").toLowerCase();
          return label === want || id === want || label.includes(want) || want.includes(label);
        }) || null;
    }
    if (!entry && gen) {
      entry = this.findCatalogEntry({
        harness,
        modelId: gen.modelId,
        providerID: gen.providerID,
      });
    }
    const base = entry
      ? selectionFromEntry(entry)
      : gen
        ? {
            harness: normalizeHarnessId(gen.harness),
            modelId: gen.modelId ?? null,
            modelLabel: gen.modelLabel || gen.modelId || "",
            providerID: gen.providerID ?? null,
            providerName: gen.providerID || null,
            harnessLabel: getHarness(gen.harness)?.label || gen.harness || harness,
            effort: gen.effort ?? null,
          }
        : null;
    const effort = info.effort ? String(info.effort).toLowerCase() : base?.effort ?? null;
    return {
      harness: base?.harness || normalizeHarnessId(harness),
      modelId: base?.modelId ?? null,
      modelLabel: base?.modelLabel || info.model || "",
      providerID: base?.providerID ?? null,
      providerName: base?.providerName || base?.providerID || null,
      harnessLabel: base?.harnessLabel || getHarness(harness)?.label || harness,
      effort: effort || null,
    };
  }

  /** The unified picker's selection: staged choice first, then the live harness. */
  currentUnifiedSelection() {
    if (this.stagedSelection) return this.stagedSelection;
    if (this.agnostic) return null;
    return this.liveUnifiedSelection();
  }

  /** Trigger label info: staged unified selection or the legacy live model info. */
  pickerTriggerInfo() {
    if (!this.unifiedPickerEnabled()) return this.currentModelInfo();
    const selection = this.currentUnifiedSelection();
    if (selection) {
      return {
        model: selection.modelLabel || selection.modelId || "Model",
        effort: selection.effort ? effortLabel(selection.effort) : null,
        harness: selection.harness,
        harnessLabel: selection.harnessLabel || this.selectionHarnessLabel(selection),
      };
    }
    return this.currentModelInfo();
  }

  /** Routing baseline for the active terminal (never the staged selection). */
  routingCurrentInfo() {
    const generation = activeGenerationOf(this.conversation);
    if (generation) {
      return {
        harness: normalizeHarnessId(generation.harness),
        modelId: generation.modelId ?? null,
        modelLabel: generation.modelLabel || "",
        providerID: generation.providerID ?? null,
        effort: generation.effort ?? null,
      };
    }
    if (!this.terminal) return null;
    const live = this.liveUnifiedSelection();
    if (live) {
      return {
        harness: live.harness,
        modelId: live.modelId ?? null,
        modelLabel: live.modelLabel || "",
        providerID: live.providerID ?? null,
        effort: live.effort ?? null,
      };
    }
    const info = this.currentModelInfo();
    return {
      harness: this.activeHarness(),
      modelId: null,
      modelLabel: info.model || "",
      providerID: null,
      effort: info.effort ? String(info.effort).toLowerCase() : null,
    };
  }

  /** Puts a failed prompt's text and context chips back in the composer. */
  restoreDraftAndContext(draft, context = []) {
    this.draftContext = [...(context || []), ...(this.draftContext || [])];
    const current = this.input.value() || "";
    this.input.set_value(current ? `${draft}\n${current}` : draft);
  }

  /** Applies the staged native model/effort switch through the harness's existing control. */
  async applyNativeSelection(selection, cx) {
    const harness = normalizeHarnessId(selection?.harness);
    const modelId = selection?.modelId ?? null;
    const effort = selection?.effort ?? null;
    const entry = this.findCatalogEntry(selection);
    this.closeModelMenu();
    cx.notify();
    if (harness === "claude-code") {
      if (!modelId) {
        if (effort) await this.chooseModel(`/effort ${effort}`, cx);
        return;
      }
      await this.switchClaudeModel(modelId, effort, cx);
      return;
    }
    if (harness === "opencode") {
      const effortVariant = effort && effort !== "default" ? effort : null;
      let model = null;
      if (entry || modelId) {
        const raw = entry?.raw && typeof entry.raw === "object" ? entry.raw : {};
        const rawVariants = Array.isArray(raw.variants)
          ? raw.variants.map((v) => (typeof v === "string" ? v : v?.id)).filter(Boolean)
          : [];
        const effortIds = Array.isArray(entry?.efforts) ? entry.efforts.filter((id) => id !== "default") : [];
        const variants = [...new Set([...rawVariants, ...effortIds])].map((id) => ({ id }));
        model = {
          ...raw,
          id: modelId || entry?.id,
          modelID: modelId || entry?.id,
          providerID: selection?.providerID ?? entry?.providerID ?? raw.providerID ?? null,
          name: selection?.modelLabel || entry?.label || modelId || entry?.id,
          variants,
        };
      }
      if (model) await this.switchOpenCodeModel(model, cx, effortVariant);
      else {
        const current = this.currentOpenCodeModel();
        if (current) await this.switchOpenCodeModel(current, cx, effortVariant);
      }
      return;
    }
    if (harness === "codex") {
      if (!modelId) {
        const currentModel = this.codexModels.find((m) => m.slug === this.currentCodexModelInfo()?.model);
        if (currentModel) await this.switchCodexModel(currentModel, effort, cx, true);
        else if (effort) await this.chooseModel(`/model --reasoning=${effort}`, cx);
        return;
      }
      const model =
        this.codexModels.find((m) => m.slug === modelId) ||
        (entry?.raw && typeof entry.raw === "object" ? entry.raw : null) || {
          slug: modelId,
          display_name: selection?.modelLabel || modelId,
          default_reasoning_level: effort || null,
          supported_reasoning_levels: [],
        };
      await this.switchCodexModel({ ...model, slug: model.slug || modelId }, effort, cx);
      return;
    }
    if (harness === "copilot") {
      const id = modelId || selection?.modelLabel || "";
      const model =
        this.copilotModels.find((m) => m.id === id) ||
        (entry?.raw && typeof entry.raw === "object" ? entry.raw : null) || {
          id,
          label: selection?.modelLabel || id,
          efforts: Array.isArray(entry?.efforts) ? entry.efforts : [],
          defaultEffort: entry?.defaultEffort || null,
        };
      await this.switchCopilotModel({ ...model, id: model.id || id }, effort, cx);
      return;
    }
    if (harness === "antigravity") {
      const family =
        (entry?.raw && typeof entry.raw === "object" ? entry.raw : null) ||
        groupAntigravityModels(this.agyModels).find((f) => f.id === modelId) ||
        null;
      const target =
        (effort && family?.variants?.[effort]) ||
        family?.variants?.default ||
        family?.variants?.medium ||
        Object.values(family?.variants || {})[0] ||
        modelId ||
        null;
      if (target) await this.switchAntigravityModel(target, cx);
      else if (effort) await this.chooseModel(`/effort ${effort}`, cx);
    }
  }

  /** Sends a routed prompt to the (possibly newly spawned) harness terminal. */
  async deliverRoutedPrompt(payload, options, cx) {
    const terminal = payload.terminal;
    const isNewTarget = terminal && terminal !== this.terminal;
    if (payload.conversation) this.conversation = payload.conversation;
    if (isNewTarget) {
      this.pendingSwitch = null;
      this.switchTo(terminal, cx);
    }
    const cleanPrompt = payload.cleanPrompt ?? options.prompt;
    const pendingText = cleanPrompt + (options.contextSuffix || "");
    const pending = this.addPendingMessage(terminal, pendingText, cx, {
      withAttachments: Boolean(options.attachmentSend),
      follow: true,
    });
    try {
      await this.sendTextToTerminal(payload.prompt, {
        terminal,
        cx,
        attachments: this.attachments,
        pending,
        contextSuffix: options.contextSuffix || "",
        reply: true,
      });
      this.markDelivered(terminal, pending);
      if (this.terminal === terminal) {
        if (this.pinned && this._cliPageUps > 0) this.returnToLive(cx);
        await this.update(cx);
      }
      cx.notify();
    } catch (err) {
      this.removePendingMessage(terminal, pending);
      throw err;
    }
  }

  /** Runs the injectable router transition for a submitted prompt. */
  runRoutedPrompt(
    { selection, prompt, contextSuffix, draft, context, attachmentSend, skipBusyWait = false },
    cx
  ) {
    if (this._routingPrompt) {
      this.restoreDraftAndContext(draft, context);
      if (attachmentSend) this._sendingTexts.delete(attachmentSend);
      this.flashNotice("A harness operation is already in progress", cx);
      cx.notify();
      return;
    }
    const before = {
      terminal: this.terminal,
      conversation: this.conversation,
      agnostic: this.agnostic,
      blocks: this.blocks,
      activeBlocks: this.activeBlocks,
    };
    const ownerSpace = this.ownerSpace();
    const spaceCwd = this.currentSpaceFolder(ownerSpace);
    const liveTermCwd = this.terminal
      ? terminals().find((t) => t.address === this.terminal)?.cwd || ""
      : "";
    const explicitPropCwd = String(props()?.folder || props()?.cwd || "").trim();
    const machine =
      this.conversation?.machine ??
      terminalMachine(this.terminal) ??
      ownerSpace?.machine ??
      this.machine ??
      this.catalogMachine();
    const cwd = this.terminal
      ? liveTermCwd || this.conversation?.cwd || this.cwd || spaceCwd
      : explicitPropCwd || spaceCwd || this.conversation?.cwd || this.cwd || "";
    if (!this.terminal && cwd) {
      this.cwd = cwd;
      if (this.conversation && (this.conversation.generations?.length || 0) === 0) {
        this.conversation.cwd = cwd;
        this.conversation.machine = machine ?? null;
      }
    }
    const digestBlocks = this.composedBlocksForDigest();
    const frozenBlocks = this.activeBlocks || [];
    const previousRef = this.agentReferenceLine();
    const fromLabel = this.selectionHarnessLabel({ harness: this.activeHarness() });
    const toLabel = this.selectionHarnessLabel(selection);
    if (!before.terminal || (before.agnostic && (before.blocks?.length || 0) === 0)) {
      this.autoRenameTab(prompt);
    }
    this._routingPrompt = true;
    cx.spawn(async (cx) => {
      let delivered = false;
      const rollback = () => {
        if (before.terminal === this.terminal && before.conversation === this.conversation) return;
        this.terminal = before.terminal;
        this.conversation = before.conversation;
        this.agnostic = before.agnostic;
        this.activeBlocks = before.activeBlocks;
        this._switchGen++;
        this._generation++;
        this._signature = "";
        this._blockKeys = "";
        this.setBlocks(before.blocks);
        this.returnToLive(cx);
      };
      try {
        const result = await routePrompt({
          conversation: this.conversation,
          terminal: this.terminal,
          selection,
          prompt,
          currentHarness: this.activeHarness(),
          currentStatus: this.status,
          current: this.routingCurrentInfo(),
          blocks: digestBlocks,
          frozenBlocks,
          previousRef,
          fromLabel,
          toLabel,
          cwd,
          machine,
          attachments: null,
          contextSuffix,
          labels: ownerLabels(installId(), this.ownerKey()),
          exec,
          run,
          storage: this.catalogStorage(),
          wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
          timeoutMs: 30_000,
          pollMs: 400,
          skipBusyWait,
          applyNativeSwitch: async ({ selection: target }) => {
            await this.applyNativeSelection(target, cx);
          },
          deliver: async (payload) => {
            await this.deliverRoutedPrompt(payload, { prompt, contextSuffix, attachmentSend }, cx);
          },
          onStatus: (status) => {
            this.bootStatus = {
              phase: status.phase || "starting",
              message: status.message || `Starting ${toLabel}…`,
              address: status.address || null,
              label: status.label || toLabel,
              blocked: false,
            };
            cx.notify();
          },
          onBlocked: ({ address }) => {
            this.bootStatus = {
              ...(this.bootStatus || {}),
              phase: "blocked",
              blocked: true,
              address: address || this.bootStatus?.address || null,
              message: `Waiting for ${toLabel}…`,
              label: toLabel,
            };
            cx.notify();
          },
        });
        if (result.action === "queued") {
          this.pendingSwitch = {
            ...(result.pendingSwitch || {}),
            target: result.pendingSwitch?.target || selection,
            prompt: result.pendingSwitch?.prompt ?? prompt,
            contextSuffix: result.pendingSwitch?.contextSuffix ?? contextSuffix,
            attachments: result.pendingSwitch?.attachments ?? null,
            draft,
            context,
            fromLabel,
            toLabel,
            message: result.message || `Waiting for ${fromLabel} to finish before switching to ${toLabel}…`,
          };
          cx.notify();
          return;
        }
        if (result.action === "failed") {
          rollback();
          this.restoreDraftAndContext(draft, context);
          this.flashNotice(result.error, cx);
          try {
            notify({
              title: "Harness switch failed",
              body: result.error instanceof Error ? result.error.message : String(result.error),
              level: "warning",
            });
          } catch (_e) {}
          cx.notify();
          return;
        }
        if (result.conversation) this.conversation = result.conversation;
        if (result.selection) {
          this.stagedSelection = this.selectionWithLabels(result.selection) || result.selection;
          this._selectionTouched = false;
        }
        if (result.terminal && result.terminal !== this.terminal) {
          this.switchTo(result.terminal, cx);
        }
        delivered = true;
        cx.notify();
      } catch (err) {
        rollback();
        this.restoreDraftAndContext(draft, context);
        this.flashNotice(err, cx);
        cx.notify();
      } finally {
        this._routingPrompt = false;
        this.bootStatus = null;
        if (attachmentSend) this._sendingTexts.delete(attachmentSend);
        if (delivered) this.pruneAttachments();
        this.loadRecentSelections(cx);
        cx.notify();
      }
    });
  }

  /** Runs a queued cross-harness switch now (after settling or Stop & switch). */
  executePendingSwitch(pending, cx) {
    if (!pending) return;
    const prompt = pending.prompt || "";
    const attachmentSend = attachmentsIn(prompt, this.attachments).length ? { text: prompt } : null;
    if (attachmentSend) this._sendingTexts.add(attachmentSend);
    this.runRoutedPrompt(
      {
        selection: pending.target,
        prompt,
        draft: pending.draft ?? prompt,
        context: pending.context || [],
        contextSuffix: pending.contextSuffix || "",
        attachmentSend,
        skipBusyWait: true,
      },
      cx
    );
  }

  /** Executes a busy-queued switch once the current harness settles. */
  flushPendingSwitch(cx) {
    if (!this.pendingSwitch || this._routingPrompt) return;
    const pending = this.pendingSwitch;
    this.pendingSwitch = null;
    this.executePendingSwitch(pending, cx);
  }

  /** Cancels a queued cross-harness switch and returns its draft to the composer. */
  cancelPendingSwitch(cx) {
    const pending = this.pendingSwitch;
    if (!pending) return;
    this.pendingSwitch = cancelPendingSwitch();
    this.restoreDraftAndContext(pending.draft ?? pending.prompt ?? "", pending.context || []);
    cx.notify();
  }

  /** Interrupts a busy harness and immediately executes the queued switch. */
  stopAndSwitchPending(cx) {
    const pending = this.pendingSwitch;
    if (!pending || this._routingPrompt) return;
    this.pendingSwitch = cancelPendingSwitch();
    const execute = () => {
      this.status = "idle";
      this.executePendingSwitch(pending, cx);
    };
    if (!this.terminal) {
      execute();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        await hcOrThrow(["interrupt", this.terminal]);
      } catch (_e) {}
      if (this.terminal) this.status = "idle";
      execute();
      cx.notify();
    });
  }

  /**
   * Makes a message just sent to a working agent join its current turn when
   * the harness queued it instead. The text is already delivered, so a failure
   * is only reported: throwing would put it back in the composer to send twice.
   */
  async steerSent(terminal, text, cx) {
    const tr = this.transcript;
    const on = terminalMachine(terminal);
    try {
      await promoteQueuedMessage({
        app: agentApp(findAgent(terminal)),
        text,
        session: tr instanceof OpenCodeTranscript && tr.terminal === terminal ? tr.sessionId : null,
        read: () => this.readLiveScreen(terminal),
        press: (key) => hcOrThrow(["keys", terminal, key]),
        api: async (args) => {
          const res = await exec("opencode", ["api", ...args], { on });
          if (res.code !== 0) throw new Error((res.stderr || res.stdout || "").trim() || `exit ${res.code}`);
          return res.stdout;
        },
        wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
      });
    } catch (err) {
      this.flashNotice(new Error(`Sent, but could not steer: ${err instanceof Error ? err.message : err}`), cx);
    }
  }

  /** Sends a single key to the agent terminal. */
  sendKey(key, cx) {
    if (!this.terminal || this._sendingAttachments || this.openCodeAttaching.has(this.terminal)) return;
    cx.spawn(async (cx) => {
      try {
        await hcOrThrow(["keys", this.terminal, key]);
        await this.update(cx);
      } catch (err) {
        this.flashNotice(err, cx);
      }
      cx.notify();
    });
  }

  /** Sends a sequence of keys to the agent terminal. */
  sendKeys(keys, cx) {
    if (!this.terminal || this._sendingAttachments || this.openCodeAttaching.has(this.terminal)) return;
    cx.spawn(async (cx) => {
      try {
        await hcOrThrow(["keys", this.terminal, ...keys]);
        await this.update(cx);
      } catch (err) {
        this.flashNotice(err, cx);
      }
      cx.notify();
    });
  }

  /** Why /new and /resume cannot run now, or null. */
  sessionCommandBlocker() {
    if (this._sendingAttachments) return "Still attaching files, try again in a moment.";
    if (this.sessionSwitching.has(this.terminal)) return "Finish the session change in the terminal first.";
    if (this.openCodeAttaching?.has(this.terminal) || this.codexSwitching) return "The agent is switching model, try again in a moment.";
    if (this.status === "working") return "Stop the agent before changing sessions.";
    if (this.status === "blocked" || this.screenChoice()) return "Answer the agent's prompt before changing sessions.";
    if (this.currentQueue().length > 0) return "Send or remove the queued messages before changing sessions.";
    return null;
  }

  /**
   * Runs the harness's own /new or /resume. Resume opens the native picker in
   * a peek over the chat; the feed follows whichever session was chosen.
   * @param {"new"|"resume"} kind
   * @param {any} cx
   */
  runSession(kind, cx) {
    const terminal = this.terminal;
    const app = agentApp(findAgent(terminal));
    if (this.demo || !terminal || !sessionCommands(app)) return;
    const blocker = this.sessionCommandBlocker();
    if (blocker) {
      this.flashNotice(blocker, cx);
      cx.notify();
      return;
    }
    const reader = this.transcript?.terminal === terminal ? this.transcript : null;
    const since = Date.now();
    this.sessionSwitching.add(terminal);
    this.closeModelMenu();
    this.pickerOpen = false;
    this.sessionMenuOpen = false;
    cx.notify();
    cx.spawn(async (cx) => {
      const info = async () => JSON.parse((await hcOrThrow(["get", terminal, "--json"])).stdout);
      try {
        const { switched, name } = await runSessionCommand({
          app,
          kind,
          read: async () => (await this.readLiveScreen(terminal)) || "",
          title: async () => (await info()).title || "",
          keys: (keys) => hcOrThrow(["keys", terminal, ...keys]),
          wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
          onPicker: () => run("terminal.peek", { terminal }),
        });
        if (switched) {
          const now = await info();
          const cwds = [...new Set([now.foreground?.cwd, now.cwd].filter(Boolean))];
          await reader?.switchSession?.({ kind, name, since, cwds, pid: now.foreground?.pid || null });
          this.forgetConversation(terminal, cx);
        }
      } catch (err) {
        if (this.terminal === terminal) this.flashNotice(err, cx);
      } finally {
        this.sessionSwitching.delete(terminal);
        if (this.terminal === terminal) await this.update(cx);
      }
      cx.notify();
    });
  }

  /**
   * Reloads the chat view for the current terminal: drops the cached transcript
   * and screen history, reads the conversation again from the agent, and
   * returns to the live tail. Unacknowledged provisional sends are dropped; the
   * agent's session, the draft and the queue are left untouched.
   * @param {any} cx
   */
  reloadChat(cx) {
    const terminal = this.terminal;
    if (this.demo || !terminal) return;
    this.sessionMenuOpen = false;
    this.pickerOpen = false;
    this.closeModelMenu();
    // Reads already in flight belong to the old view; the new generation drops them.
    this._generation++;
    this._switchGen++;
    this.diffView = null;
    this.handoffView = null;
    this.contextMenu = null;
    this.feedSelection = null;
    this._updating = false;
    // A fresh reader resolves the agent's current session from scratch.
    this.transcript = null;
    this.transcriptCache.delete(terminal);
    this.historyCache.delete(terminal);
    this.rawHistoryCache.delete(terminal);
    // Provisional "Sending…" rows the transcript never acknowledged are stale.
    this.pendingMessages.delete(terminal);
    this.rawText = "";
    this._liveScreen = null;
    this._screenAt = 0;
    this._lastText = undefined;
    this._signature = "";
    this._blockKeys = "";
    this._feedSource = null;
    this._transcriptQuota = null;
    this._cliLines = 0;
    this._cliFetching = false;
    this._cliExhausted = false;
    this._cliPageUps = 0;
    this._transcriptFetching = false;
    this._readFor = null;
    this._restoredScrollFor = terminal;
    this._contentHeight = 0;
    this._pendingPrepend = null;
    this._feedRowHeights.clear();
    this.expanded.clear();
    this.activeBlocks = [];
    this.setBlocks(this.displayBlocksFrom([]));
    this.reloadConversation(cx);
    this.returnToLive(cx);
    this.updateGitBranch();
    this.primeScreenModel(cx);
    this.refreshLater(cx);
    const notice = "Chat reloaded";
    this.notice = notice;
    cx.timer.after(2000, (cx) => {
      if (this.notice === notice) {
        this.notice = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  /** Drops what the chat cached of the terminal's previous conversation. */
  forgetConversation(terminal, cx) {
    this.historyCache.delete(terminal);
    this.rawHistoryCache.delete(terminal);
    this.pendingMessages.delete(terminal);
    if (this.terminal !== terminal) return;
    // A poll still reading the old conversation must drop its result.
    this._generation++;
    this._updating = false;
    this._signature = "";
    this._blockKeys = "";
    this._lastText = undefined;
    this._liveScreen = null;
    this._screenAt = 0;
    this._screenSwitch = null;
    this._feedSource = null;
    this._readFor = null;
    this.claudePending = null;
    this.agyPendingModel = null;
    this._cliLines = 0;
    this._cliExhausted = false;
    this._cliPageUps = 0;
    this.expanded.clear();
    this.activeBlocks = [];
    this.setBlocks([]);
    this.returnToLive(cx);
  }

  /** Floating menu for native session commands, handoff, and chat reload. */
  renderSessionMenu(t) {
    const agent = findAgent(this.terminal);
    const commands = sessionCommands(agentApp(agent));
    if (!agent) return null;
    const enabled = !this.sessionCommandBlocker();
    const item = (kind, label, icon, note, tooltip, itemEnabled, onClick) =>
      h_flex()
        .id(`session-${kind}`)
        .w_full()
        .items_center()
        .justify_between()
        .gap(8)
        .px(10)
        .h(30)
        .rounded(8)
        .opacity(itemEnabled ? 1 : 0.5)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(tooltip)
        .on_click((_e, cx) => onClick(cx))
        .child(
          h_flex()
            .items_center()
            .gap(8)
            .child(svg(`mods/agent-chat/icons/${icon}.svg`).size(13).text_color(t.dim))
            .child(div().text_size(12.5).text_color(t.foreground).child(label))
        )
        .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note)));
    return v_flex()
      .id("chat-session-menu")
      .w(200)
      .p(6)
      .gap(2)
      .bg(t.raised || t.surface)
      .when(Boolean(commands), (el) => el
        .child(item("new", "New", "plus", commands.new, `New session (${commands.new})`, enabled, (cx) => this.runSession("new", cx)))
        .child(item("resume", "Resume", "history", commands.resume, `Resume session (${commands.resume})`, enabled, (cx) => this.runSession("resume", cx))))
      .child(item("handoff", "Prepare handoff", "corner-up-right", "", "Copy handoff to clipboard", true, (cx) => this.prepareHandoff(cx)))
      .child(div().w_full().h(1).my(4).bg(withAlpha(t.border, "80")))
      .child(item("reload", "Reload", "refresh", "", "Reload the chat view", true, (cx) => this.reloadChat(cx)));
  }

  /** Starts handoff preparation for the connected agent and copies the result to the clipboard. */
  prepareHandoff(cx) {
    this.sessionMenuOpen = false;
    this.contextMenu = null;
    cx.notify();
    if (this.demo || !findAgent(this.terminal)) return;
    startHandoff(this.terminal, cx);
  }

  /** Stops / interrupts the running agent. */
  stop(cx) {
    this.interrupt(cx);
  }

  /** Interrupts the running agent. */
  interrupt(cx) {
    if (!this.terminal) return;
    cx.spawn(async (cx) => {
      try {
        await hcOrThrow(["interrupt", this.terminal]);
        await this.update(cx);
      } catch (err) {
        this.flashNotice(err, cx);
      }
      cx.notify();
    });
  }

  /**
   * Primary click on a feed row: expands or collapses thinking, tool calls,
   * and long user prompts.
   * @param {string} key
   * @param {any} cx
   */
  onFeedItemClick(key, cx) {
    const block = this.findFeedBlock(key);
    if (!block || block.type === "seam") return;
    if (block.type === "user") {
      const lines = (block.text || "").split("\n");
      if (lines.length > 10 || (block.text || "").length > 600) {
        if (this.expanded.has(block.ekey)) this.expanded.delete(block.ekey);
        else this.expanded.add(block.ekey);
        cx.notify();
      }
      return;
    }
    if (block.type === "assistant" || block.type === "notice") return;
    if (this.expanded.has(block.ekey)) this.expanded.delete(block.ekey);
    else this.expanded.add(block.ekey);
    cx.notify();
  }

  /** Alias for backward compatibility. */
  onRowClick(key, cx) {
    this.onFeedItemClick(key, cx);
  }

  /** Secondary click on a feed row: open its actions menu. */
  onRowMenu(block, event, cx) {
    cx.stop_propagation();
    if (!block || block.type === "seam" || block.type === "spacer") return;
    this.openContextMenu(
      {
        // The ekey is the row's stable identity: a reveal renames `key` as it
        // streams, and the menu must not vanish mid-use.
        owner: `row-${block.ekey}`,
        key: block.key,
        ekey: block.ekey,
        text: this.blockContextText(block),
        selectionPath: this.feedTextPath(block),
        anchor: "feed",
      },
      event,
      cx
    );
  }

  /**
   * The text a block contributes as context: a tool group's calls, a tool's
   * title and detail, or a message's full (revealed) text.
   * @param {any} block
   * @returns {string}
   */
  blockContextText(block) {
    if (!block) return "";
    if (block.type === "tool_group") {
      return (block.tools || []).map((x) => [x.title, x.detail].filter(Boolean).join("\n")).join("\n\n");
    }
    if (block.type === "tool") return [block.title, block.detail].filter(Boolean).join("\n");
    return block.revealFull ?? block.text ?? "";
  }

  /**
   * The pasteable hc reference for the agent this chat is attached to, shaped
   * like the tab menu's Copy reference: address first, then context.
   * @returns {string}
   */
  agentReferenceLine() {
    const address = this.terminal;
    if (!address) return "";
    const term = terminals().find((x) => x.address === address);
    const agent = findAgent(address);
    const pane =
      panes().find((pn) => pn.terminal === address) ??
      panes().find((pn) => pn.terminal && String(address).endsWith(`/${pn.terminal}`));
    const space =
      spaces().find((s) => (s.tabs ?? []).some((tab) => tab.id === pane?.tab)) ??
      spaces().find((s) => s.active) ??
      null;
    const tab = (space?.tabs ?? []).find((x) => x.id === pane?.tab) ?? (space?.tabs ?? []).find((x) => x.active) ?? null;
    const status = agent?.status;
    return agentReference({
      address,
      machine: space?.machine ?? terminalMachine(address),
      app: agentApp(agent) || "agent",
      state: typeof status === "string" ? status : status?.state ?? "",
      title: agent?.title || term?.name || term?.title || "",
      tab: tab ? { id: tab.id, name: tab.name } : null,
      space: space ? { id: space.id, name: space.name } : null,
      cwd: term?.cwd || pane?.cwd || "",
    });
  }

  /**
   * Stable root for a row's selectable TextViews. An epoch prevents a
   * renumbered row from inheriting a previous row's selection.
   * @param {{ekey: string}} block
   * @returns {string}
   */
  feedTextPath(block) {
    return `feed-text-${this._switchGen}-${this._keyEpoch || 0}-${block.ekey}`;
  }

  /**
   * Remembers a TextView's settled selection so the right-click menu can offer
   * it as context. `path` is the TextView id the selection came from.
   * @param {string} path
   * @param {any} selection
   */
  trackFeedSelection(path, selection) {
    if (selection?.text) this.feedSelection = { text: selection.text, path };
    else if (this.feedSelection?.path === path) this.feedSelection = null;
  }

  /**
   * Opens the actions menu at the click, inside its row or code block.
   * Row menus live on the feed container (above every row and outside the
   * clipped viewport), positioned at the pointer and kept on screen; a code
   * block's menu stays on the block, which the row handler cannot reach.
   * @param {{owner: string, key: string, ekey: string, text: string, selectionPath: string, anchor?: "feed"|"code"}} target
   * @param {any} event the press as on_mouse_down reports it
   * @param {any} cx
   */
  openContextMenu(target, event, cx) {
    if (!target) return;
    const local = event?.local_position ?? { x: 0, y: 0 };
    const bounds = event?.bounds;
    let x = Math.round(local.x ?? 0);
    let y = Math.round(local.y ?? 0);
    if (target.anchor === "feed") {
      // The row menu is drawn on the feed container: convert the click from
      // the row's content coordinates to the viewport, then clamp it so no
      // part of the menu falls outside the visible feed.
      const scrollY = this.pinned ? this.currentFeedLayout().maxScroll : Math.max(0, this.scrollY || 0);
      const rowTop = this._feedBounds?.get(target.ekey)?.top;
      const viewportTop = Number.isFinite(rowTop) ? rowTop - scrollY : 0;
      const width = this._feedWidth > 0 ? this._feedWidth : Math.round(bounds?.width ?? 0);
      const height = this._feedHeight > 0 ? this._feedHeight : viewportTop + Math.round(bounds?.height ?? 0);
      x = Math.max(8, Math.min(x, Math.max(8, width - CONTEXT_MENU_WIDTH - 8)));
      y = Math.max(8, Math.min(viewportTop + y, Math.max(8, height - CONTEXT_MENU_HEIGHT - 8)));
    } else {
      const width = Math.round(bounds?.width ?? 0);
      x = Math.max(
        6,
        width > CONTEXT_MENU_WIDTH ? Math.min(x, width - CONTEXT_MENU_WIDTH - 6) : x
      );
      if (bounds?.height && y + CONTEXT_MENU_HEIGHT > bounds.height && y - CONTEXT_MENU_HEIGHT >= 0) {
        y -= CONTEXT_MENU_HEIGHT;
      }
      y = Math.max(0, y);
    }
    // Focusing the menu can clear the native selection before the item is clicked.
    const selection = this.feedSelection;
    const selectedText = selection?.path.startsWith(`${target.selectionPath}.`) ? selection.text : "";
    this.contextMenu = { ...target, selectedText, x, y };
    this.pickerOpen = false;
    this.sessionMenuOpen = false;
    this.closeModelMenu();
    cx.notify();
  }

  /** Closes the right-click menu, if one is open. */
  closeContextMenu(cx) {
    if (!this.contextMenu) return;
    this.contextMenu = null;
    cx?.notify();
  }

  /** Copies the connected agent's hc reference, like the tab menu does. */
  copyAgentReference(cx) {
    const line = this.agentReferenceLine();
    if (!line) return;
    this.contextMenu = null;
    cx.write_to_clipboard(line);
    this.flashNotice("Copied agent reference", cx);
    cx.notify();
  }

  /** Stages the selected excerpt, or the clicked block, as a removable context reference. */
  useContextInComposer(cx) {
    const menu = this.contextMenu;
    const text = menu?.selectedText || menu?.text;
    if (!text) return;
    this.draftContext = [...this.draftContext, text];
    this.contextMenu = null;
    this.input.focus();
    cx.notify();
  }

  /** Receives the Explorer's menu action in an on-screen chat copy. */
  listenForFileContext(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        if (await nextCommand() === "file-context") this.takeFileContextRequest(cx);
      }
    });
  }

  /** Claims a menu request once, even if multiple chat copies are visible. */
  takeFileContextRequest(cx) {
    if (!this.terminal || this.demo || !this.isShown()) return;
    const request = shared("agent-chat.file-context");
    if (!request || Date.now() - request.time > 3000 || request.tab !== focused()?.tab) return;
    if (request.on !== terminalMachine(this.terminal)) {
      this.flashNotice("This file is on another machine", cx);
      cx.notify();
      return;
    }
    setShared("agent-chat.file-context", null);
    this.stageFileReferences([request.path], request.on, cx);
  }

  /** Accepts an Explorer release only when this pane received that same release. */
  takeExplorerDrop(event, cx) {
    const drop = shared("agent-chat.explorer-drop");
    const position = event.position;
    if (!drop || Date.now() - drop.time > 250 || drop.x !== position.x || drop.y !== position.y) return;
    setShared("agent-chat.explorer-drop", null);
    cx.stop_propagation();
    this.stageFileReferences([drop.path], drop.on, cx);
  }

  /** Adds the path as context for the agent to open on its own machine. */
  stageFileReferences(paths, on, cx) {
    if (this.demo || !this.terminal) return;
    if (on !== terminalMachine(this.terminal)) {
      this.flashNotice("This file is on another machine", cx);
      cx.notify();
      return;
    }
    const files = [...new Set(paths)].filter((path) =>
      typeof path === "string" && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path) && !path.includes("\0") &&
      !this.draftContext.some((entry) => entry?.path === path && entry.on === on)
    );
    this.draftContext = [...this.draftContext, ...files.map((path) => ({ path, on }))];
    this.input.focus();
    cx.notify();
  }

  /** Serializes staged excerpts after the user's instruction when the message is sent. */
  formatContext(context = []) {
    return context.map((entry) => {
      const text = typeof entry === "string" ? entry : `File: ${JSON.stringify(entry.path)}`;
      return `\n\n<context>\n${text.replaceAll("</context>", "&lt;/context&gt;")}\n</context>`;
    }).join("");
  }

  /**
   * The anchor at the click, holding the actions menu.
   * @param {string} owner the row or code unit this menu belongs to
   * @param {any} t theme
   * @param {any} cx
   */
  renderMenuAnchor(owner, t, cx) {
    const menu = this.contextMenu;
    if (!menu) return null;
    return div()
      .id(`ctx-anchor-${owner}`)
      .absolute()
      .left(menu.x)
      .top(menu.y)
      .child(this.renderContextMenu(t, cx));
  }

  /**
   * The actions menu: copy the agent reference, or use the selection/block as
   * context in the composer.
   * @param {any} t theme
   * @param {any} cx
   */
  renderContextMenu(t, cx) {
    const menu = this.contextMenu;
    if (!menu) return null;
    const item = (id, icon, label, hint, action) =>
      h_flex()
        .id(id)
        .h(30)
        .px(8)
        .gap(8)
        .rounded(6)
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => action(cx))
        .child(svg(icon).size(13).flex_none().text_color(t.muted || t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(label))
        .when(Boolean(hint), (el) =>
          el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(hint))
        );
    return v_flex()
      .id("chat-context-menu")
      .w(CONTEXT_MENU_WIDTH)
      .p(5)
      .gap(1)
      .rounded(10)
      .bg(t.popover || t.raised)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      // A press on the menu must not reach the row (or the root) and dismiss
      // it before the item's click lands.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .child(
        item(
          "ctx-copy-reference",
          "mods/agent-chat/icons/copy.svg",
          "Copy agent reference",
          terminalLocalAddress(this.terminal),
          (cx) => this.copyAgentReference(cx)
        )
      )
      .when(Boolean(menu.selectedText || menu.text), (el) => el.child(
        item(
          "ctx-use-context",
          "mods/agent-chat/icons/corner-up-right.svg",
          menu.selectedText ? "Use selection as context" : "Use block as context",
          "",
          (cx) => this.useContextInComposer(cx)
        )
      ))
      .when(!this.demo && Boolean(findAgent(this.terminal)), (el) => el.child(
        item("ctx-prepare-handoff", "mods/agent-chat/icons/corner-up-right.svg",
          "Prepare handoff", "", (cx) => this.prepareHandoff(cx))
      ));
  }

  /** Resolves actions on recorded, frozen or provisional feed rows. */
  findFeedBlock(key) {
    return this.blocks.find((b) => b.key === key) || this.readingBlocks?.find((b) => b.key === key) ||
      this.currentPendingMessages().find(({ row }) => row.key === key)?.row;
  }

  copy(text, id, cx) {
    cx.write_to_clipboard(text);
    this.copiedKey = id;
    cx.notify();
    cx.timer.after(1500, (cx) => {
      if (this.copiedKey === id) {
        this.copiedKey = null;
        cx.notify();
      }
    });
  }

  renderAgentPicker(t, monoFont, cx, maxH = 420) {
    if (!this.pickerOpen) return null;

    const liveAgents = agents();
    const liveTerminals = terminals().filter((term) => term.state === "live");
    const agentAddresses = new Set(liveAgents.map((a) => a.address));
    const subterminals = liveTerminals.filter((term) => !agentAddresses.has(term.address));

    return v_flex()
      .id("agent-picker-dropdown")
      .w_full()
      .max_h(maxH)
      .p(10)
      .gap(8)
      .bg(t.raised || t.surface)
      .border_b(1)
      .border_color(t.border)
      // Follow focused agent row
      .child(
        h_flex()
          .id("pick-follow-focused")
          .flex_none()
          .items_center()
          .justify_between()
          .px(8)
          .py(6)
          .rounded(6)
          .bg(this.followFocused ? withAlpha(t.accent, "1a") : t.background)
          .border_1()
          .border_color(this.followFocused ? t.accent : t.border)
          .cursor_pointer()
          .on_click((_e, cx) => {
            this.followFocused = !this.followFocused;
            if (this.followFocused) {
              this.switchTo(resolveTerminal(), cx);
            }
            this.pickerOpen = false;
            cx.notify();
          })
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .child(
                svg(this.followFocused ? "mods/agent-chat/icons/check.svg" : "mods/agent-chat/icons/chat.svg")
                  .size(14)
                  .text_color(this.followFocused ? t.accent : t.dim)
              )
              .child(
                div()
                  .text_size(12)
                  .font_medium()
                  .text_color(this.followFocused ? t.accent : t.foreground)
                  .child("Follow focused agent")
              )
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child("Auto-switches with focused pane")
          )
      )
      // Live Agents & Sub-agents List
      .child(
        v_flex()
          .id("agent-picker-list")
          .max_h(Math.max(80, maxH - 72))
          .overflow_y_scrollbar()
          .gap(4)
          .child(div().px(4).text_size(10.5).font_semibold().text_color(t.dim).child("LIVE AGENTS & TERMINALS"))
          .children([
            ...liveAgents.map((ag) => {
              const isSelected = ag.address === this.terminal;
              return h_flex()
                .id(`pick-${ag.address}`)
                .items_center()
                .justify_between()
                .px(8)
                .py(6)
                .rounded(6)
                .bg(isSelected ? t.hover : t.background)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.followFocused = false;
                  this.pickerOpen = false;
                  this.switchTo(ag.address, cx);
                })
                .child(
                  h_flex()
                    .items_center()
                    .gap(8)
                    .child(iconFor(ag.program, 14, t.accent))
                    .child(
                      div()
                        .text_size(12)
                        .font_medium()
                        .text_color(isSelected ? t.accent : t.foreground)
                        .child(ag.title || ag.program?.name || ag.address)
                    )
                    .child(
                      div()
                        .px(4)
                        .py(1)
                        .rounded(3)
                        .bg(t.raised)
                        .text_size(10)
                        .font_family(monoFont)
                        .text_color(t.dim)
                        .child(ag.address)
                    )
                )
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(
                      div()
                        .size(6)
                        .rounded_full()
                        .bg(
                          ag.status === "working"
                            ? t.working
                            : ag.status === "blocked"
                            ? t.blocked
                            : ag.status === "done"
                            ? t.done
                            : t.dim
                        )
                    )
                    .when(isSelected, (el) =>
                      el.child(svg("mods/agent-chat/icons/check.svg").size(12).text_color(t.accent))
                    )
                );
            }),
            ...subterminals.map((term) => {
              const isSelected = term.address === this.terminal;
              const termName =
                term.name || term.report?.app || term.foreground?.name || term.program?.name || term.address;
              const parentNote = term.parent ? `(sub-agent of ${term.parent})` : null;
              const rawStat =
                term.status?.state || term.status?.word || (typeof term.status === "string" ? term.status : "idle");

              return h_flex()
                .id(`pick-${term.address}`)
                .items_center()
                .justify_between()
                .px(8)
                .py(6)
                .rounded(6)
                .bg(isSelected ? t.hover : t.background)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.followFocused = false;
                  this.pickerOpen = false;
                  this.switchTo(term.address, cx);
                })
                .child(
                  h_flex()
                    .items_center()
                    .gap(8)
                    .child(iconFor(term.program, 14, t.accent))
                    .child(
                      div()
                        .text_size(12)
                        .font_medium()
                        .text_color(isSelected ? t.accent : t.foreground)
                        .child(termName)
                    )
                    .when(Boolean(parentNote), (el) =>
                      el.child(div().text_size(10.5).text_color(t.dim).child(parentNote))
                    )
                    .child(
                      div()
                        .px(4)
                        .py(1)
                        .rounded(3)
                        .bg(t.raised)
                        .text_size(10)
                        .font_family(monoFont)
                        .text_color(t.dim)
                        .child(term.address)
                    )
                )
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(
                      div()
                        .size(6)
                        .rounded_full()
                        .bg(
                          rawStat === "working"
                            ? t.working
                            : rawStat === "blocked"
                            ? t.blocked
                            : rawStat === "done"
                            ? t.done
                            : t.dim
                        )
                    )
                    .when(isSelected, (el) =>
                      el.child(svg("mods/agent-chat/icons/check.svg").size(12).text_color(t.accent))
                    )
                );
            }),
          ])
      );
  }

  /**
   * Returns the active multiple-choice question when the agent is blocked on a
   * `question` / `ask_question` / `AskUserQuestion` tool call, or null.
   * @param {Array<object>} [blocks] blocks to search (defaults to the feed)
   */
  pendingQuestion(blocks = this.blocks) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      const tools = b.type === "tool_group" ? b.tools || [] : b.type === "tool" ? [b] : [];
      for (let j = tools.length - 1; j >= 0; j--) {
        const tool = tools[j];
        if (!tool || !/^(?:question|ask_question|askuserquestion|request_user_input)$/i.test(tool.name || "")) continue;
        // Readers can mark a question done while the agent is blocked. A result
        // or error distinguishes a completed question from one waiting for input.
        if (tool.status === "error" || tool.status === "failed" || (tool.status === "done" && tool.detail?.trim())) continue;
        const qs = tool.input?.questions;
        if (!Array.isArray(qs) || qs.length === 0) continue;
        const q = qs[0];
        if (!q?.question || !Array.isArray(q.options) || q.options.length === 0) continue;
        const options = q.options
          .map((opt) =>
            typeof opt === "string"
              ? { label: opt, description: "" }
              : { label: String(opt?.label || opt?.text || "").trim(), description: String(opt?.description || "").trim() }
          )
          .filter((opt) => opt.label);
        if (options.length > 0) return { question: String(q.question).trim(), options };
      }
      if (b.type === "user") break;
    }
    return null;
  }

  /**
   * A blocked agent's selection menu: the dialog text, one row per option and
   * Cancel. Clicking a row moves the terminal's highlight to it and confirms.
   * @param {any} t theme
   * @param {{ title: string, body: string[], options: { label: string, description?: string }[], selected: number }} choice
   * @param {Function} btn button factory from renderPendingApprovalActions
   * @param {{onChoose: Function, onCancel: Function}} actions
   */
  renderChoiceCard(t, choice, btn, { onChoose, onCancel }) {
    const { title, body, options, selected } = choice;
    return v_flex()
      .id("pending-question-card")
      .w_full()
      .max_w(COLUMN)
      .mb(10)
      .p(12)
      .gap(8)
      .rounded(12)
      .bg(withAlpha(t.blocked, "14"))
      .border_1()
      .border_color(t.blocked)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(svg("mods/agent-chat/icons/shield-alert.svg").size(16).flex_none().text_color(t.blocked))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .child(title || "The agent needs a choice")
          )
      )
      .when(body.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(4)
            .children(body.map((line) => div().text_size(11.5).text_color(t.dim).child(line)))
        )
      )
      .child(
        v_flex()
          .w_full()
          .gap(4)
          .children(
            options.map((opt, idx) =>
              v_flex()
                .id(`pending-q-opt-${idx}`)
                .w_full()
                .px(10)
                .py(7)
                .gap(2)
                .rounded(8)
                .bg(t.raised)
                .border_1()
                .border_color(idx === selected ? t.blocked : t.border)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => onChoose(idx, cx))
                .child(
                  div()
                    .text_size(12.5)
                    .font_medium()
                    .text_color(t.foreground)
                    .child(`${idx + 1}. ${opt.label}`)
                )
                .when(Boolean(opt.description), (el) =>
                  el.child(div().text_size(11.5).text_color(t.dim).child(opt.description))
                )
            )
          )
      )
      .child(
        h_flex()
          .items_center()
          .justify_end()
          .child(btn("act-cancel", "Cancel (Esc)", onCancel))
      );
  }

  /**
   * Gets the visible selection menu. Keyboard hints can establish that a
   * dialog is active even before the agent reports a blocked status.
   * @returns {ReturnType<typeof parseScreenChoice>}
   */
  screenChoice() {
    const choice = this._liveScreen?.choice ?? null;
    if (choice?.confirmed || this.status === "blocked") return choice;
    return this.status !== "working" && this.blocks.length === 0 ? choice : null;
  }

  /** Rechecks the menu and its highlight before acting on a rendered choice. */
  respondToScreenChoice(terminal, choice, index, cx) {
    if (!terminal || terminal !== this.terminal || this._choiceSending) return;
    const switchGen = this._switchGen;
    this._choiceSending = true;
    cx.spawn(async (cx) => {
      try {
        const text = await this.readLiveScreen(terminal);
        if (terminal !== this.terminal || switchGen !== this._switchGen) return;
        if (text === null) throw new Error("Could not read the agent's current prompt.");
        this.recordLiveScreen(text, cx);
        const current = this.screenChoice();
        if (!current || current.title !== choice.title ||
            current.body.join("\n") !== choice.body.join("\n") ||
            current.options.length !== choice.options.length ||
            current.options.some((option, i) => option.label !== choice.options[i].label)) return;

        if (index === null) {
          await hcOrThrow(["keys", terminal, "esc"]);
        } else {
          const step = index - current.selected;
          const keys = [...Array(Math.abs(step)).fill(step > 0 ? "down" : "up"), "enter"];
          await hcOrThrow(["keys", terminal, ...keys]);
        }
      } catch (err) {
        this.flashNotice(err, cx);
      } finally {
        this._choiceSending = false;
        this._screenAt = 0;
        await this.update(cx);
      }
    });
  }

  /**
   * Renders quick approval actions or interactive decision options when the agent is blocked.
   */
  renderPendingApprovalActions(t, cx) {
    const screenChoice = this.screenChoice();
    if (this.status !== "blocked" && !screenChoice) return null;

    const btn = (id, label, onClick, primary = false) =>
      div()
        .id(id)
        .px(12)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .border_1()
        .border_color(primary ? t.blocked : t.border)
        .bg(primary ? t.blocked : t.raised)
        .text_color(primary ? (t.background || "#ffffff") : t.foreground)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.85))
        .on_click((_e, cx) => onClick(cx))
        .child(label);

    if (screenChoice) {
      const terminal = this.terminal;
      return this.renderChoiceCard(t, screenChoice, btn, {
        onChoose: (index, cx) => this.respondToScreenChoice(terminal, screenChoice, index, cx),
        onCancel: (cx) => this.respondToScreenChoice(terminal, screenChoice, null, cx),
      });
    }

    const pendingQ = this.pendingQuestion();
    if (pendingQ) {
      return this.renderChoiceCard(t, { title: pendingQ.question, body: [], options: pendingQ.options, selected: 0 }, btn, {
        onChoose: (index, cx) => this.sendKeys([...Array(index).fill("down"), "enter"], cx),
        onCancel: (cx) => this.sendKey("esc", cx),
      });
    }

    // Blocked at an idle composer: the agent asked a question in prose and
    // wants a typed reply, so approval keys would do nothing useful.
    if (!screenAwaitsChoice(this._liveScreen?.text)) {
      return h_flex()
        .id("pending-reply-hint")
        .w_full()
        .max_w(COLUMN)
        .mb(8)
        .px(4)
        .gap(6)
        .items_center()
        .child(svg("mods/agent-chat/icons/shield-alert.svg").size(13).flex_none().text_color(t.blocked))
        .child(
          div()
            .text_size(12)
            .text_color(t.dim)
            .child("The agent is waiting for your reply")
        );
    }

    return v_flex()
      .id("pending-approval-card")
      .w_full()
      .max_w(COLUMN)
      .mb(10)
      .p(12)
      .gap(8)
      .rounded(12)
      .bg(withAlpha(t.blocked, "14"))
      .border_1()
      .border_color(t.blocked)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(svg("mods/agent-chat/icons/shield-alert.svg").size(16).text_color(t.blocked))
          .child(
            div()
              .text_size(13)
              .font_semibold()
              .text_color(t.blocked)
              .child("Waiting for approval")
          )
      )
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .flex_wrap()
          .child(btn("act-approve", "Approve (Enter)", (cx) => this.sendKey("enter", cx), true))
          .child(btn("act-yes", "Yes (y)", (cx) => this.sendKeys(["y", "enter"], cx)))
          .child(btn("act-opt2", "Option 2 (2)", (cx) => this.sendKeys(["down", "enter"], cx)))
          .child(btn("act-no", "No (n)", (cx) => this.sendKeys(["n", "enter"], cx)))
          .child(btn("act-cancel", "Cancel (Esc)", (cx) => this.sendKey("esc", cx)))
      );
  }

  /**
   * One feed row. Stateless: the wrapper in feedRow owns the click handlers.
   * @param {object} block
   * @param {any} t theme
   * @param {string} monoFont
   */
  renderRow(block, t, monoFont) {
    const column = (content) =>
      h_flex()
        .w_full()
        .justify_center()
        .child(
          v_flex()
            .w_full()
            .max_w(COLUMN)
            .px(24)
            .child(content)
        );

    if (block.type === "spacer") return div().w_full().h(block.size);
    if (block.type === "seam") {
      const fromLabel = this.seamEndpointLabel(block.fromHarness, block.fromModel) || "Previous harness";
      const toLabel = this.seamEndpointLabel(block.toHarness, block.toModel) || "Next harness";
      const actionButton = (id, icon, label, tooltip, onClick) =>
        h_flex()
          .id(id)
          .h(26)
          .items_center()
          .gap(5)
          .px(9)
          .rounded(6)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(tooltip)
          .on_click((event, cx) => {
            cx.stop_propagation?.();
            onClick(event, cx);
          })
          .child(svg(`mods/agent-chat/icons/${icon}.svg`).size(12).text_color(t.dim))
          .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(label));
      return column(
        v_flex()
          .w_full()
          .py(10)
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .w_full()
              .items_center()
              .gap(10)
              .child(div().flex_1().h(1).bg(withAlpha(t.border, "80")))
              .child(
                h_flex()
                  .id(`seam-label-${block.id || block.fromTerminal || "handoff"}`)
                  .items_center()
                  .gap(6)
                  .px(10)
                  .py(2)
                  .rounded_full()
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .child(svg("mods/agent-chat/icons/corner-up-right.svg").size(11).text_color(t.dim))
                  .child(
                    div()
                      .font_family(monoFont)
                      .text_size(11)
                      .text_color(t.dim)
                      .child(`${fromLabel} → ${toLabel}`)
                  )
              )
              .child(div().flex_1().h(1).bg(withAlpha(t.border, "80")))
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .when(Boolean(block.fromTerminal), (el) =>
                el.child(
                  actionButton(
                    `seam-peek-${block.id || block.fromTerminal}`,
                    "eye",
                    `Peek ${block.fromTerminal}`,
                    `View ${block.fromTerminal} in Herdr`,
                    () => {
                      if (block.fromTerminal && block.fromTerminal !== "demo") {
                        run("terminal.peek", { terminal: block.fromTerminal });
                      }
                    }
                  )
                )
              )
              .child(
                actionButton(
                  `seam-handoff-${block.id || block.fromTerminal || "handoff"}`,
                  "corner-up-right",
                  "Handoff",
                  block.handoffPath || "View handoff digest",
                  (_event, cx) => {
                    this.handoffView = block;
                    cx.notify();
                  }
                )
              )
          )
      );
    }
    const copied = this.copiedKey === block.ekey;
    const copiedNote = () =>
      h_flex()
        .items_center()
        .gap(4)
        .pt(4)
        .child(svg("mods/agent-chat/icons/check.svg").size(11).text_color(t.done))
        .child(div().text_size(11).text_color(t.done).child("Copied"));

    if (block.type === "user") {
      const isLong = Boolean(block.isLong);
      const isExpanded = this.expanded.has(block.ekey);
      const provisional = block.provisional;
      let displayText = block.text || "";
      const handoff = unwrapHandoffPrompt(displayText);
      if (handoff.hasHandoff) displayText = handoff.prompt;
      if (isLong && !isExpanded) {
        displayText = block.preview;
      }

      return column(
        v_flex()
          .w_full()
          .items_end()
          .pt(18)
          .pb(6)
          // A message from another agent (`hc send`): say who sent it.
          .when(Boolean(block.from), (el) =>
            el.child(
              div()
                .pb(4)
                .pr(4)
                .text_size(11)
                .text_color(t.dim)
                .child(`from ${block.from}`)
            )
          )
          .child(
            v_flex()
              .max_w(560)
              .px(14)
              .py(10)
              .rounded(16)
              .bg(withAlpha(t.accent, provisional ? "12" : "2e"))
              .border_1()
              .border_color(withAlpha(t.accent, provisional ? "40" : "80"))
              .cursor_pointer()
              .child(
                div()
                  .text_size(14)
                  .line_height("22px")
                  .when(Boolean(bodyFont()), (el) => el.font_family(bodyFont()))
                  .text_color(t.foreground)
                  .child(displayText)
              )
              .when(isLong, (el) =>
                el.child(
                  div()
                    .pt(6)
                    .text_size(11.5)
                    .font_medium()
                    .text_color(t.accent)
                    .child(
                      isExpanded
                        ? "Show less"
                        : `Show full message (${block.lineCount} lines)`
                    )
                )
              )
              .when(Boolean(provisional), (el) => el.child(
                div().pt(3).text_size(11).text_color(t.dim).child(provisional)
              ))
          )
          .when(copied, (el) => el.child(copiedNote()))
      );
    }

    if (block.type === "assistant") {
      const changedFiles = block.changedFiles || [];
      // Line counts per file; a file an edit named without its text counts 0.
      const changeByFile = new Map((block.changes || []).map((c) => [c.file, c]));
      const totals = changeTotals(block.changes || []);
      const addColor = t.ansi2 || "#22c55e";
      const removeColor = t.ansi1 || "#ef4444";
      const counts = (added, removed, size) =>
        h_flex()
          .flex_none()
          .gap(4)
          .font_family(monoFont)
          .text_size(size)
          .when(added > 0, (el) => el.child(div().text_color(addColor).child(`+${added}`)))
          .when(removed > 0, (el) => el.child(div().text_color(removeColor).child(`−${removed}`)));

      return column(
        v_flex()
          .w_full()
          .py(8)
          .gap(6)
          .child(
            div()
              .w_full()
              .text_size(14)
              .line_height("22px")
              .when(Boolean(bodyFont()), (el) => el.font_family(bodyFont()))
              .text_color(t.foreground)
              .child(
                this.renderMarkdownBlocks(
                  block.mdBlocks || parseMarkdownBlocks(block.text || ""),
                  t,
                  monoFont,
                  this.feedTextPath(block)
                )
              )
          )
          // Assistant Message Meta bar
          .child(
            h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .pt(4)
              .child(
                h_flex()
                  .items_center()
                  .gap(6)
                  .flex_wrap()
                  .when(changedFiles.length > 0, (el) =>
                    el
                      .child(svg("mods/agent-chat/icons/square-pen.svg").size(12).text_color(t.dim))
                      // "Edited 3 files +42 −7": the turn's change at a glance.
                      .child(
                        h_flex()
                          .flex_none()
                          .items_center()
                          .gap(6)
                          .child(
                            div()
                              .text_size(11.5)
                              .text_color(t.dim)
                              .child(`Edited ${changedFiles.length} ${changedFiles.length === 1 ? "file" : "files"}`)
                          )
                          .child(counts(totals.added, totals.removed, 11.5))
                      )
                      .children(
                        changedFiles.slice(0, this.allFilesShown.has(block.ekey) ? changedFiles.length : 5).map((f) => {
                          const change = changeByFile.get(f);
                          return h_flex()
                            .items_center()
                            .gap(5)
                            .px(6)
                            .py(1.5)
                            .rounded(4)
                            .bg(t.raised)
                            .border_1()
                            .border_color(t.border)
                            .font_family(monoFont)
                            .text_size(11)
                            .text_color(t.dim)
                            .tooltip(`${f} · show diff`)
                            .cursor_pointer()
                            .hover((s) => s.bg(t.hover).text_color(t.foreground))
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.openFileDiff(block, f, change, cx);
                            })
                            .child(div().child(basename(f)))
                            .when(Boolean(change), (el) => el.child(counts(change.added, change.removed, 10.5)));
                        })
                      )
                      .when(changedFiles.length > 5 && !this.allFilesShown.has(block.ekey), (el) =>
                        el.child(
                          div()
                            .id(`more-files-${block.ekey}`)
                            .text_size(11)
                            .text_color(t.dim)
                            .cursor_pointer()
                            .hover((s) => s.text_color(t.foreground))
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.allFilesShown.add(block.ekey);
                              cx.notify();
                            })
                            .child(`+${changedFiles.length - 5} more`)
                        )
                      )
                  )
              )
              // Only the confirmation: a "Right-click to copy" hint under every
              // reply is noise, so the tip lives once in the composer footer.
              .when(copied, (el) =>
                el.child(
                  h_flex()
                    .items_center()
                    .gap(4)
                    .child(svg("mods/agent-chat/icons/check.svg").size(11).text_color(t.done))
                    .child(div().text_size(11).text_color(t.done).child("Copied"))
                )
              )
          )
      );
    }

    const open = this.expanded.has(block.ekey);
    const chevron = svg(open ? "mods/agent-chat/icons/chevron-down.svg" : "mods/agent-chat/icons/chevron-right.svg")
      .size(11)
      .text_color(t.dim);
    const detailBox = (text) => {
      const content =
        typeof text === "string"
          ? text
          : text && typeof text === "object"
            ? (() => {
                try {
                  return JSON.stringify(text, null, 2) ?? String(text);
                } catch (_e) {
                  return String(text);
                }
              })()
            : String(text ?? "");
      return div()
        .w_full()
        .mt(6)
        .p(12)
        .rounded(10)
        .bg(t.raised)
        .text_size(12)
        .line_height("18px")
        .font_family(monoFont)
        .text_color(t.dim)
        .child(content);
    };
    // Thinking is reasoning, not a reply: a bounded, scrollable panel, drawn
    // dimmer than a reply. Its text is Markdown (models write `**headings**`),
    // so it goes through the same renderer instead of showing raw asterisks.
    // Every bounded panel is named: the feed is rebuilt on each poll and rows
    // shift as turns arrive, so a panel identified only by its position would
    // lose its scroll offset (or take another panel's) on the next repaint.
    const thinkingBox = (text, id) =>
      div()
        .id(`${id}-scroll`)
        .w_full()
        .max_h(280)
        .overflow_y_scrollbar()
        .child(
          div()
            .w_full()
            .mt(6)
            .p(12)
            .rounded(10)
            .bg(t.raised)
            .text_size(13)
            .line_height("21px")
            .text_color(t.dim)
            .child(this.renderMarkdownBlocks(parseMarkdownBlocks(text || ""), t, monoFont, id))
        );

    if (block.type === "thought") {
      const isRunning = block.status === "running";
      const line = block.liveLine;
      const label = isRunning
        ? (line ? `Thinking — ${line}` : "Thinking…")
        : (line ? `Thought · ${line}` : (block.duration ? `Thought for ${block.duration}` : "Thought"));

      return column(
        v_flex()
          .w_full()
          .py(4)
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .items_center()
              .gap(8)
              .cursor_pointer()
              .child(
                svg("mods/agent-chat/icons/brain.svg")
                  .size(13)
                  .flex_none()
                  .text_color(isRunning ? t.working : t.dim)
              )
              .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.dim).child(label))
              .child(chevron)
          )
          .when(open, (el) =>
            el.child(
              thinkingBox(block.text || block.summary || "", `${this.feedTextPath(block)}.thought`)
            )
          )
          .when(copied, (el) => el.child(copiedNote()))
      );
    }

    // Errors, warnings, interruptions, model switches: distinct from assistant prose.
    if (block.type === "notice") {
      const tone = block.tone || "info";
      const errColor = t.ansi1 || "#ef4444";
      const warnColor = t.blocked || t.ansi3 || "#f59e0b";

      if (tone === "warning" || tone === "error") {
        const color = tone === "error" ? errColor : warnColor;
        return column(
          h_flex()
            .w_full()
            .items_start()
            .gap(8)
            .my(6)
            .px(12)
            .py(7)
            .rounded(8)
            .bg(withAlpha(color, "14"))
            .border_1()
            .border_color(withAlpha(color, "55"))
            .child(svg("mods/agent-chat/icons/shield-alert.svg").size(13).flex_none().mt(2).text_color(color))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .font_family(monoFont)
                .text_size(11.5)
                .line_height("18px")
                .text_color(color)
                .child(block.text || "")
            )
            .when(block.count > 1, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(6)
                  .py(1)
                  .rounded_full()
                  .bg(withAlpha(color, "22"))
                  .border_1()
                  .border_color(withAlpha(color, "44"))
                  .font_family(monoFont)
                  .text_size(10.5)
                  .line_height("14px")
                  .text_color(color)
                  .child(`×${block.count}`)
              )
            )
        );
      }

      return column(
        h_flex()
          .w_full()
          .items_center()
          .gap(10)
          .py(8)
          .child(div().flex_1().h(1).bg(withAlpha(t.border, "80")))
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .px(10)
              .py(2)
              .rounded_full()
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .child(svg("mods/agent-chat/icons/corner-up-right.svg").size(11).text_color(t.dim))
              .child(
                div()
                  .font_family(monoFont)
                  .text_size(11)
                  .text_color(t.dim)
                  .child(block.text || "")
              )
          )
          .child(div().flex_1().h(1).bg(withAlpha(t.border, "80")))
      );
    }

    if (block.type === "tool") {
      const action = block.action || "other";
      const iconPath = toolActionIcon(action);
      const isRunning = block.status === "running";
      const isFailed = block.hasFailure || block.status === "error";
      const errColor = t.ansi1 || "#ef4444";

      return column(
        v_flex()
          .w_full()
          .py(3)
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .min_w(0)
              .cursor_pointer()
              .child(
                isRunning
                  ? svg("mods/agent-chat/icons/refresh.svg").size(12).text_color(t.working)
                  : svg(iconPath)
                      .size(13)
                      .text_color(isFailed ? errColor : t.dim)
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12.5)
                  .font_family(monoFont)
                  .text_color(isFailed ? errColor : t.dim)
                  .child(block.title || "Tool call")
              )
              .when(Boolean(block.detail), (el) => el.child(chevron))
          )
          .when(open && Boolean(block.detail), (el) => el.child(detailBox(block.detail)))
          .when(copied, (el) => el.child(copiedNote()))
      );
    }

    if (block.type === "tool_group") {
      const summaryKind = block.summaryKind || "mixed";
      const iconPath = toolActionIcon(summaryKind);
      const isRunning = block.status === "running";
      const errColor = t.ansi1 || "#ef4444";
      const failedCount = (block.tools || []).filter((x) => x.hasFailure || x.status === "error").length;
      const summaryText = block.summary || `Used ${block.count} tools`;

      return column(
        v_flex()
          .w_full()
          .py(3)
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .min_w(0)
              .cursor_pointer()
              .child(
                isRunning
                  ? svg("mods/agent-chat/icons/refresh.svg").size(12).text_color(t.working)
                  : svg(iconPath).size(13).text_color(t.dim)
              )
              .child(div().flex_none().text_size(13).text_color(t.foreground).child(summaryText))
              .when(failedCount > 0, (el) =>
                el.child(
                  div()
                    .flex_none()
                    .px(6)
                    .py(1)
                    .rounded(4)
                    .border_1()
                    .border_color(withAlpha(errColor, "66"))
                    .text_size(10.5)
                    .text_color(errColor)
                    .child(`${failedCount} failed`)
                )
              )
              // Always fills the row, so the count and chevron sit at the right edge.
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .text_color(t.dim)
                  .child(block.activity ? `· ${block.activity}` : "")
              )
              .when(block.count > 0, (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(10.5)
                    .font_family(monoFont)
                    .text_color(t.dim)
                    .child(String(block.count))
                )
              )
              .child(chevron)
          )
          .when(open, (el) =>
            el.child(
              v_flex()
                .w_full()
                .mt(6)
                .pl(8)
                .gap(4)
                .border_l(2)
                .border_color(withAlpha(t.border, "70"))
                .children([
                  ...(block.thoughts || [])
                    .map((thought, thoughtIndex) => ({ thought, thoughtIndex }))
                    .filter(({ thought }) => Boolean(thought.text))
                    .map(({ thought, thoughtIndex }) => {
                      // Like a tool call: one line, opens on its own.
                      const thoughtKey = `${block.ekey}:thought${thoughtIndex}`;
                      const thoughtOpen = this.expanded.has(thoughtKey);
                      const line = liveThoughtLine(thought.text);
                      const thinking = thought.status === "running";
                      return v_flex()
                        .w_full()
                        .child(
                          h_flex()
                            .id(`thought-${thoughtKey}`)
                            .items_center()
                            .gap(8)
                            .py(2)
                            .cursor_pointer()
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              if (this.expanded.has(thoughtKey)) this.expanded.delete(thoughtKey);
                              else this.expanded.add(thoughtKey);
                              cx.notify();
                            })
                            .child(
                              svg("mods/agent-chat/icons/brain.svg")
                                .size(12)
                                .text_color(thinking ? t.working : t.dim)
                            )
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .text_size(12)
                                .text_color(t.dim)
                                .child(
                                  thinking
                                    ? line ? `Thinking — ${line}` : "Thinking…"
                                    : line ? `Thought · ${line}` : "Thought"
                                )
                            )
                            .child(
                              svg(
                                thoughtOpen
                                  ? "mods/agent-chat/icons/chevron-down.svg"
                                  : "mods/agent-chat/icons/chevron-right.svg"
                              )
                                .size(11)
                                .text_color(t.dim)
                            )
                        )
                        .when(thoughtOpen, (el) =>
                          el.child(thinkingBox(thought.text, `${this.feedTextPath(block)}.thought.${thoughtIndex}`))
                        );
                    }),
                  ...block.tools.map((tool, toolIndex) => {
                    // Each call opens on its own; output stays folded until asked for.
                    const toolKey = `${block.ekey}:tool${toolIndex}`;
                    const toolOpen = this.expanded.has(toolKey);
                    return v_flex()
                      .w_full()
                      .child(
                        h_flex()
                          .id(`tool-${toolKey}`)
                          .items_center()
                          .gap(8)
                          .py(2)
                          .when(Boolean(tool.detail), (el) =>
                            el.cursor_pointer().on_click((_e, cx) => {
                              cx.stop_propagation();
                              if (this.expanded.has(toolKey)) this.expanded.delete(toolKey);
                              else this.expanded.add(toolKey);
                              cx.notify();
                            })
                          )
                          .child(
                            tool.status === "running"
                              ? svg("mods/agent-chat/icons/refresh.svg").size(11).text_color(t.working)
                              : svg(toolActionIcon(tool.action || "other"))
                                  .size(12)
                                  .text_color(tool.status === "error" || tool.hasFailure ? errColor : t.dim)
                          )
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .truncate()
                              .text_size(12)
                              .font_family(monoFont)
                              .text_color(tool.status === "error" || tool.hasFailure ? errColor : t.dim)
                              .child(tool.title || "Tool")
                          )
                          .when(Boolean(tool.detail), (el) =>
                            el.child(
                              svg(
                                toolOpen
                                  ? "mods/agent-chat/icons/chevron-down.svg"
                                  : "mods/agent-chat/icons/chevron-right.svg"
                              )
                                .size(11)
                                .text_color(t.dim)
                            )
                          )
                      )
                      .when(toolOpen && Boolean(tool.detail), (e) =>
                        e.child(
                          div()
                            .id(`tool-scroll-${toolKey}`)
                            .w_full()
                            .max_h(240)
                            .overflow_y_scrollbar()
                            .child(detailBox(tool.detail))
                        )
                      );
                  }),
                ])
            )
          )
          .when(copied, (el) => el.child(copiedNote()))
      );
    }

    return div();
  }

  /**
   * Opens external HTTP(S) URLs in the browser and internal file links/paths in `file-editor`.
   * @param {string} url
   * @param {any} cx
   */
  handleLinkClick(url, cx) {
    if (!url || typeof url !== "string") return;
    const trimmed = url.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      cx.open_url(trimmed);
      return;
    }
    if (!this.hasFileEditor) return;

    const term = terminals().find((t) => t.address === this.terminal);
    const activeSpace = this.ownerSpace();
    const cwd = term?.cwd || this.conversation?.cwd || this.currentSpaceFolder(activeSpace) || "";
    const resolved = resolveInternalFileLink(trimmed, cwd);
    if (!resolved) return;

    const on = terminalMachine(this.terminal) ?? activeSpace?.machine ?? null;
    try {
      const openTabs = shared("file-editor.openTabs") || {};
      const fileKey = resolved.folder ? `${resolved.folder}/${resolved.file}` : resolved.file;
      const existingTabId = openTabs[fileKey]?.tabId;
      if (existingTabId && (activeSpace?.tabs || []).some((tab) => tab.id === existingTabId)) {
        run("tab.select", { id: existingTabId });
        return;
      }

      const tabProps = { folder: resolved.folder, file: resolved.file };
      if (on) tabProps.on = on;
      run("tab.new", { name: resolved.name, mod: "file-editor", props: tabProps });
    } catch (_e) {}
  }

  /**
   * Renders parsed Markdown blocks with real list indentation, headings, code blocks,
   * blockquotes, and tables (since native TextView.markdown only renders inline runs).
   */
  renderMarkdownBlocks(blocks, t, monoFont, path, gap = 10, depth = 0) {
    if (!blocks || blocks.length === 0) return div();
    return v_flex()
      .w_full()
      .gap(gap)
      .children(blocks.map((block, i) => this.renderMarkdownBlock(block, t, monoFont, `${path}.${i}`, depth)));
  }

  renderMarkdownBlock(block, t, monoFont, path, depth = 0) {
    switch (block.type) {
      case "heading": {
        const sizes = { 1: 22, 2: 18, 3: 16, 4: 14.5, 5: 14, 6: 13.5 };
        const sz = sizes[block.level] || 14;
        return div()
          .w_full()
          .min_w(0)
          .font_weight(600)
          .text_size(sz)
          .line_height(`${Math.round(sz * 1.35)}px`)
          .text_color(block.level === 6 ? t.dim : t.foreground)
          .when(block.level <= 2, (el) => el.border_b(1).border_color(withAlpha(t.border, "80")).pb(4))
          .child(
            TextView.markdown(path, block.text || "")
              .selectable(true)
              .on_selection_change((sel, _cx) => this.trackFeedSelection(path, sel))
              .on_link_click((url, cx) => this.handleLinkClick(url, cx))
          );
      }
      case "paragraph": {
        if (!block.text || !block.text.trim()) return div();
        return div()
          .w_full()
          .min_w(0)
          .text_size(14)
          .line_height("22px")
          .text_color(t.foreground)
          .child(
            TextView.markdown(path, block.text)
              .selectable(true)
              .on_selection_change((sel, _cx) => this.trackFeedSelection(path, sel))
              .on_link_click((url, cx) => this.handleLinkClick(url, cx))
          );
      }
      case "code": {
        const codeText = block.text || "";
        const codeKey = `${path}.code`;
        const codeOwner = `code-${path}`;
        const escapedCode = codeText.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        const codeViewPath = `${path}.text`;
        const copied = this.copiedKey === codeKey;
        // A code block is its own copy unit: the copy control and the actions
        // menu both take the snippet, not the whole reply around it. Inside
        // the block's horizontal scroller the row's secondary-click handler is
        // not guaranteed to run, so the handler lives on the block itself.
        const copyCode = (cx) => {
          if (!codeText) return;
          cx.stop_propagation();
          this.copy(codeText, codeKey, cx);
        };
        return v_flex()
          .w_full()
          .relative()
          .on_mouse_down("right", (event, cx) => {
            cx.stop_propagation();
            this.openContextMenu(
              { owner: codeOwner, key: codeKey, ekey: codeKey, text: codeText, selectionPath: path, anchor: "code" },
              event,
              cx
            );
          })
          // The menu is a sibling of the clipped surface, so its own box
          // cannot hide it.
          .when(this.contextMenu?.owner === codeOwner, (el) => el.child(this.renderMenuAnchor(codeOwner, t, cx)))
          .child(
            v_flex()
              .w_full()
              .rounded(8)
              .bg(t.raised)
              .border_1()
              .border_color(withAlpha(t.border, "70"))
              .overflow_hidden()
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .gap(8)
                  .px(10)
                  .pt(8)
                  .pb(2)
                  .when(Boolean(block.lang), (el) =>
                    el.child(
                      div()
                        .font_family(monoFont)
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(block.lang)
                    )
                  )
                  .child(
                    h_flex()
                      .id(`code-copy-${codeKey}`)
                      .flex_none()
                      .items_center()
                      .gap(4)
                      .px(6)
                      .py(2)
                      .rounded(4)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => copyCode(cx))
                      .child(
                        svg(copied ? "mods/agent-chat/icons/check.svg" : "mods/agent-chat/icons/copy.svg")
                          .size(11)
                          .text_color(copied ? t.done : t.dim)
                      )
                      .child(
                        div()
                          .text_size(10.5)
                          .text_color(copied ? t.done : t.dim)
                          .child(copied ? "Copied" : "Copy")
                      )
                  )
              )
              .child(
                v_flex()
                  .w_full()
                  .px(10)
                  .pb(10)
                  .items_start()
                  .overflow_x_scroll()
                  .child(
                    v_flex()
                      .font_family(monoFont)
                      .text_size(12.5)
                      .line_height("19px")
                      .text_color(t.foreground)
                      .child(
                        TextView.html(codeViewPath, `<pre><code>${escapedCode}</code></pre>`)
                          .selectable(true)
                          .on_selection_change((sel, _cx) => this.trackFeedSelection(codeViewPath, sel))
                      )
                  )
              )
          );
      }
      case "image":
        return this.renderImageRef({ alt: block.alt || "", src: block.src || "" }, t, monoFont);
      case "hr":
        return div().w_full().h(1).my(4).bg(withAlpha(t.border, "80"));
      case "quote":
        return h_flex()
          .w_full()
          .gap(12)
          .child(div().w(3).h_full().flex_none().rounded(2).bg(t.dim))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_color(t.dim)
              .child(this.renderMarkdownBlocks(block.blocks || [], t, monoFont, path, 8, depth))
          );
      case "list": {
        const bullets = ["•", "◦", "▪"];
        const bullet = bullets[depth % bullets.length];
        return v_flex()
          .w_full()
          .gap(4)
          .pl(8)
          .children(
            (block.items || []).map((item, i) => {
              const marker =
                item.checked !== null
                  ? div()
                      .w(14)
                      .h(14)
                      .mt(4)
                      .flex_none()
                      .rounded(3)
                      .border_1()
                      .border_color(item.checked ? t.accent : t.border)
                      .when(item.checked, (el) =>
                        el
                          .bg(t.accent)
                          .flex()
                          .items_center()
                          .justify_center()
                          .child(div().text_size(10).text_color(t.background || "#fff").child("✓"))
                      )
                  : div()
                      .w(block.ordered ? 22 : 12)
                      .flex_none()
                      .text_size(14)
                      .line_height("22px")
                      .text_color(t.dim)
                      .child(block.ordered ? `${block.start + i}.` : bullet);
              return h_flex()
                .w_full()
                .items_start()
                .gap(6)
                .child(marker)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .child(this.renderMarkdownBlocks(item.blocks || [], t, monoFont, `${path}.${i}`, 4, depth + 1))
                );
            })
          );
      }
      case "table": {
        const cols = Math.max(1, (block.header || []).length);
        const renderTableRow = (cells, rowIdx, isHeader) =>
          h_flex()
            .w_full()
            .when(isHeader, (el) => el.bg(t.raised))
            .when(!isHeader && rowIdx > 1, (el) => el.border_t(1).border_color(t.border))
            .children(
              Array.from({ length: cols }, (_, c) => {
                const align = block.align?.[c] || "left";
                const content = cells[c] ?? "";
                return div()
                  .flex_1()
                  .min_w(0)
                  .px(10)
                  .py(5)
                  .when(c < cols - 1, (el) => el.border_r(1).border_color(t.border))
                  .child(
                    h_flex()
                      .w_full()
                      .when(align === "right", (el) => el.justify_end())
                      .when(align === "center", (el) => el.justify_center())
                      .child(
                        div()
                          .min_w(0)
                          .text_size(13)
                          .line_height("20px")
                          .text_color(t.foreground)
                          .when(isHeader, (el) => el.font_weight(600))
                          .child(
                            content.trim()
                              ? TextView.markdown(`${path}.r${rowIdx}.c${c}`, content)
                                  .selectable(true)
                                  .on_selection_change((sel, _cx) => this.trackFeedSelection(`${path}.r${rowIdx}.c${c}`, sel))
                                  .on_link_click((url, cx) => this.handleLinkClick(url, cx))
                              : ""
                          )
                      )
                  );
              })
            );
        return div()
          .w_full()
          .overflow_x_scroll()
          .child(
            v_flex()
              .min_w(320)
              .border_1()
              .border_color(t.border)
              .rounded(6)
              .overflow_hidden()
              .child(renderTableRow(block.header || [], 0, true))
              .children((block.rows || []).map((cells, r) => renderTableRow(cells, r + 1, false)))
          );
      }
      default:
        return div();
    }
  }

  /**
   * A Markdown image in a reply. The native Markdown view draws none, and the
   * host only loads images from the app's own folder, so the reference shows
   * as an attachment row: what it is, and where it lives.
   * @param {{alt: string, src: string}} img
   * @param {any} t theme
   * @param {string} monoFont
   */
  renderImageRef(img, t, monoFont) {
    const name = basename(img.src.split("?")[0]) || img.src;
    return h_flex()
      .w_full()
      .pt(10)
      .pb(6)
      .child(
        h_flex()
          .max_w_full()
          .items_center()
          .gap(8)
          .px(10)
          .py(6)
          .rounded(8)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .when(this.hasFileEditor, (el) =>
            el
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.handleLinkClick(img.src, cx);
              })
          )
          .child(svg("mods/agent-chat/icons/paperclip.svg").size(13).flex_none().text_color(t.dim))
          .child(
            div()
              .flex_none()
              .text_size(12.5)
              .text_color(t.foreground)
              .child(img.alt || name)
          )
          .child(
            div()
              .min_w(0)
              .truncate()
              .text_size(11)
              .font_family(monoFont)
              .text_color(t.dim)
              .child(img.src)
          )
      );
  }

  /** Debug/preview rows: top and bottom breathing room around the turns. */
  feedRows() {
    return [
      { type: "spacer", key: "__top", ekey: "__top", size: 12 },
      ...this.blocks,
      { type: "spacer", key: "__bottom", ekey: "__bottom", size: 24 },
    ];
  }

  /**
   * One feed row plus its actions. In a plain flex column a row can own its
   * handlers (the old virtual list had to route them through the list).
   * @param {object} block
   * @param {any} t theme
   * @param {string} monoFont
   */
  feedRow(block, t, monoFont) {
    if (block.type === "spacer") return this.renderRow(block, t, monoFont);
    return div()
      // The epoch changes when rows are renumbered (prependToReading): a row
      // must not inherit another row's element, whose size GPUI reports only
      // when it changes, or the row is never measured.
      .id(`feed-row-${this._switchGen}-${this._keyEpoch || 0}-${block.ekey}`)
      .w_full()
      .on_size_change(this.observeFeedRow(block.ekey))
      .on_click((_e, cx) => this.onFeedItemClick(block.key, cx))
      .on_mouse_down("right", (event, cx) => this.onRowMenu(block, event, cx))
      .child(this.renderRow(block, t, monoFont));
  }

  /** A pill that loads one page of older turns above the window or fetches from transcript/CLI. */
  renderLoadEarlier(t, cx, mode = "memory") {
    const label = this._cliFetching
      ? "Loading earlier from terminal…"
      : this._transcriptFetching
      ? "Loading earlier messages…"
      : mode === "cli"
      ? "Load earlier from terminal"
      : "Load earlier messages";
    return h_flex()
      .id(`${LOAD_EARLIER_ROW}-${this._switchGen}`)
      .w_full()
      .on_size_change(this.observeFeedRow(LOAD_EARLIER_ROW))
      .justify_center()
      .py(10)
      .child(
        h_flex()
          .id("chat-load-earlier")
          .items_center()
          .gap(6)
          .px(12)
          .py(5)
          .rounded_full()
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (mode === "memory") this.loadEarlier(cx);
            else if (mode === "transcript") this.fetchEarlierFromTranscript(cx);
            else this.fetchEarlierFromCli(cx);
          })
          .child(svg("mods/agent-chat/icons/arrow-up.svg").size(12).text_color(t.dim))
          .child(div().text_size(12).text_color(t.dim).child(label))
      );
  }

  /** The floating "Scroll to end" / "New messages" pill over the feed. */
  renderScrollPill(t, cx) {
    return h_flex()
      .absolute()
      .bottom(8)
      .left(0)
      .right(0)
      .justify_center()
      .child(
        h_flex()
          .id("scroll-to-end-pill")
          .items_center()
          .gap(6)
          .px(12)
          .py(5)
          .rounded_full()
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.returnToLive(cx))
          .child(svg("mods/agent-chat/icons/arrow-down.svg").size(12).text_color(t.foreground))
          .child(
            div()
              .text_size(12)
              .font_medium()
              .text_color(t.foreground)
              .child(this.hasPending ? "New messages" : "Scroll to end")
          )
      );
  }

  /**
   * The sticky prompt pill pinned to the top of the feed: the last user
   * message the reader has reached, i.e. the prompt being answered at this
   * scroll point. Clicking it scrolls that message into view. It floats over
   * the feed (like the scroll-to-end pill) so it never shifts the reading
   * window; `top` keeps it clear of the load-earlier pill at the very top.
   * The pill hugs the left edge of the feed column (same measure and padding
   * as the rows) instead of centering itself over the text, so its left edge
   * stays anchored to the reading column as the prompt changes. Its fill
   * stays opaque over feed content, with hover feedback on the border.
   * @param {{ block: object, offset: number | null, beforeWindow?: true }} sticky governing prompt from stickyUserForViewport
   * @param {string} label one-line prompt text for the pill
   * @param {any} t theme
   * @param {any} cx
   * @param {number} top px offset from the feed top
   * @param {number} [rightInset] right padding, wider to clear the prompts button
   */
  renderStickyUserPill(sticky, label, t, cx, top, rightInset = 24) {
    const tip = label.length > 240 ? `${label.slice(0, 240)}…` : label;
    return h_flex()
      .absolute()
      .top(top)
      .left(0)
      .right(0)
      .justify_center()
      .child(
        h_flex()
          .w_full()
          .max_w(COLUMN)
          .pl(24)
          .pr(rightInset)
          .child(
            h_flex()
              .id("chat-sticky-user")
              .max_w_full()
              .items_center()
              .gap(6)
              .px(12)
              .py(6)
              .rounded_full()
              .bg(t.raised)
              .border_1()
              .border_color(withAlpha(t.accent, "80"))
              .cursor_pointer()
              .hover((s) => s.border_color(t.accent))
              .tooltip(tip)
              .on_click((_e, cx) => this.scrollToStickyUser(sticky, cx))
              .child(
                svg("mods/agent-chat/icons/corner-up-right.svg").size(12).flex_none().text_color(t.accent)
              )
              .child(div().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(label))
          )
      );
  }

  /**
   * Opens what the reply's turn did to `file` as a diff over the feed. An
   * edit whose text was not recorded has no diff: the file opens instead.
   * @param {object} block the reply whose chip was clicked
   * @param {string} file
   * @param {{added: number, removed: number}|undefined} change its counts
   * @param {any} cx
   */
  openFileDiff(block, file, change, cx) {
    let list = this.readingBlocks || this.blocks;
    let index = list.findIndex((b) => b.ekey === block.ekey);
    if (index < 0) {
      list = this.blocks;
      index = list.findIndex((b) => b.ekey === block.ekey);
    }
    const lines = fileDiff(turnTools(list, index), file);
    if (lines.length === 0) {
      this.handleLinkClick(file, cx);
      return;
    }
    this.diffView = { file, lines, added: change?.added || 0, removed: change?.removed || 0 };
    cx.notify();
  }

  /**
   * The diff panel a changed-file chip opens (openFileDiff): the file, its
   * counts, a button that opens the file itself, and the turn's lines, added
   * in green and removed in red, with a gap between edits.
   * @param {any} t theme
   * @param {string} monoFont
   */
  renderDiffView(t, monoFont) {
    const view = this.diffView;
    const addColor = t.ansi2 || "#22c55e";
    const removeColor = t.ansi1 || "#ef4444";
    const MAX_LINES = 1500;
    const shown = view.lines.slice(0, MAX_LINES);
    const iconButton = (id, icon, tip, onClick) =>
      h_flex()
        .id(id)
        .size(24)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(svg(icon).size(13).text_color(t.dim));
    const rows = shown.map((line, i) => {
      if (line.kind === "@") {
        return div().w_full().h(1).my(6).bg(t.border);
      }
      const tint = line.kind === "+" ? addColor : line.kind === "-" ? removeColor : null;
      return h_flex()
        .w_full()
        .items_start()
        .when(Boolean(tint), (el) => el.bg(withAlpha(tint, "1f")))
        .child(
          div()
            .flex_none()
            .w(18)
            .pl(6)
            .text_color(tint || t.dim)
            .child(line.kind === " " ? "" : line.kind)
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .pr(8)
            .text_color(line.kind === " " ? t.dim : t.foreground)
            .child(line.text || " ")
        );
    });
    // The scrollbar wraps its element, so the position goes on a plain box around it.
    return div()
      .id("chat-diff-view")
      .absolute()
      .top(8)
      .left(12)
      .right(12)
      .rounded(12)
      .bg(t.raised || t.surface)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        v_flex()
          .w_full()
          .child(
            h_flex()
              .w_full()
              .flex_none()
              .items_center()
              .gap(8)
              .px(12)
              .py(8)
              .border_b_1()
              .border_color(t.border)
              .child(svg("mods/agent-chat/icons/square-pen.svg").size(12).text_color(t.dim))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .font_family(monoFont)
                  .text_size(12)
                  .text_color(t.foreground)
                  .tooltip(view.file)
                  .child(view.file)
              )
              .child(
                h_flex()
                  .flex_none()
                  .gap(4)
                  .font_family(monoFont)
                  .text_size(11.5)
                  .when(view.added > 0, (el) => el.child(div().text_color(addColor).child(`+${view.added}`)))
                  .when(view.removed > 0, (el) => el.child(div().text_color(removeColor).child(`−${view.removed}`)))
              )
              .when(this.hasFileEditor, (el) =>
                el.child(
                  iconButton("chat-diff-open", "mods/agent-chat/icons/corner-up-right.svg", "Open file", (cx) =>
                    this.handleLinkClick(view.file, cx)
                  )
                )
              )
              .child(
                iconButton("chat-diff-close", "mods/agent-chat/icons/x.svg", "Close (Esc)", (cx) => {
                  this.diffView = null;
                  cx.notify();
                })
              )
          )
          .child(
            v_flex()
              .id(`chat-diff-lines-${view.file}`)
              .w_full()
              // As tall as its lines, up to the feed (less the header and margins).
              .max_h(Math.max(120, (this._feedHeight > 0 ? this._feedHeight : 420) - 60))
              .py(6)
              .font_family(monoFont)
              .text_size(11.5)
              .line_height("18px")
              .overflow_y_scrollbar()
              .children(rows)
              .when(view.lines.length > MAX_LINES, (el) =>
                el.child(
                  div()
                    .px(12)
                    .py(6)
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`${view.lines.length - MAX_LINES} more lines`)
                )
              )
          )
      );
  }

  /** One end of a harness switch seam, naming both the harness and its model. */
  seamEndpointLabel(harness, model) {
    const harnessLabel = getHarness(harness)?.label || harness || "";
    const modelLabel = String(model || "").trim();
    if (harnessLabel && modelLabel && modelLabel !== harnessLabel) {
      return `${harnessLabel} · ${modelLabel}`;
    }
    return modelLabel || harnessLabel;
  }

  /** The lightweight handoff digest/path overlay opened from a seam row. */
  renderHandoffView(t, cx) {
    const seam = this.handoffView;
    if (!seam) return null;
    const monoFont = settings().font_family ?? "JetBrains Mono";
    const fromLabel = this.seamEndpointLabel(seam.fromHarness, seam.fromModel) || "Previous harness";
    const toLabel = this.seamEndpointLabel(seam.toHarness, seam.toModel) || "Next harness";
    const preview = seam.digestPreview || "No digest preview recorded.";
    return div()
      .id("chat-handoff-view")
      .absolute()
      .top(8)
      .left(12)
      .right(12)
      .rounded(12)
      .bg(t.raised || t.surface)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        v_flex()
          .w_full()
          .child(
            h_flex()
              .w_full()
              .items_center()
              .gap(8)
              .px(12)
              .py(8)
              .border_b_1()
              .border_color(t.border)
              .child(svg("mods/agent-chat/icons/corner-up-right.svg").size(12).text_color(t.dim))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(`Handoff · ${fromLabel} → ${toLabel}`)
              )
              .child(
                div()
                  .id("chat-handoff-close")
                  .size(24)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(6)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .tooltip("Close (Esc)")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.handoffView = null;
                    cx.notify();
                  })
                  .child(svg("mods/agent-chat/icons/x.svg").size(13).text_color(t.dim))
              )
          )
          .child(
            v_flex()
              .w_full()
              .p(12)
              .gap(8)
              .max_h(Math.max(120, (this._feedHeight > 0 ? this._feedHeight : 420) - 70))
              .overflow_y_scrollbar()
              .when(Boolean(seam.handoffPath), (el) =>
                el.child(
                  h_flex()
                    .w_full()
                    .items_center()
                    .gap(8)
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .font_family(monoFont)
                        .text_size(11.5)
                        .text_color(t.foreground)
                        .tooltip(seam.handoffPath)
                        .child(seam.handoffPath)
                    )
                    .child(
                      div()
                        .id("chat-handoff-copy-path")
                        .text_size(11)
                        .text_color(t.accent)
                        .cursor_pointer()
                        .hover((s) => s.text_color(t.foreground))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.copy(seam.handoffPath, "handoff-path", cx);
                        })
                        .child("Copy path")
                    )
                )
              )
              .child(
                div()
                  .w_full()
                  .text_size(12)
                  .line_height("19px")
                  .text_color(t.dim)
                  .child(preview)
              )
          )
      );
  }

  /**
   * The prompt rail at the feed's right edge, centered: one thick line per
   * loaded prompt, oldest at the top. The line of the prompt being read
   * (currentPromptKey) and the one under the pointer stand out; resting on a
   * line shows its prompt, and a click scrolls to it.
   * @param {Array<{block: object, label: string, number: number}>} outline from promptOutline, oldest first
   * @param {string|null} currentKey the ekey of the prompt being read
   * @param {any} t theme
   */
  renderPromptRail(outline, currentKey, t) {
    const feedHeight = this._feedHeight > 0 ? this._feedHeight : 420;
    // Lines spread out up to 14px apart, and pack closer when there are many.
    const rowH = Math.max(5, Math.min(14, (feedHeight - 48) / outline.length));
    const rows = outline.map(({ block, label, number }) => {
      const current = block.ekey === currentKey;
      const hovered = block.ekey === this.railHover;
      return h_flex()
        .id(`chat-rail-${block.ekey}`)
        .w(36)
        .h(rowH)
        .flex_none()
        .items_center()
        .justify_end()
        .pr(8)
        .cursor_pointer()
        .tooltip(`${number}. ${label}`)
        .on_hover((over, cx) => {
          if (over) this.railHover = block.ekey;
          else if (this.railHover === block.ekey) this.railHover = null;
          cx.notify();
        })
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.scrollToStickyUser({ block, offset: null }, cx);
          cx.notify();
        })
        .child(
          div()
            .h(Math.min(4, Math.max(2, rowH - 3)))
            .w(current || hovered ? 22 : 14)
            .rounded_full()
            .bg(current ? t.accent : hovered ? t.foreground : withAlpha(t.dim, "80"))
        );
    });
    return v_flex()
      .id("chat-prompt-rail")
      .absolute()
      .top(0)
      .bottom(0)
      .right(0)
      .w(36)
      .justify_center()
      .child(v_flex().w_full().children(rows));
  }

  /**
   * The scrolling feed. Rows are laid out top-to-bottom in a deterministic
   * viewport anchored by `scrollFromBottom` (`0` = pinned to live tail).
   * Scrolling up freezes the window and lazy-loads older batches as needed.
   * The sticky prompt is hidden while any user row intersects the viewport.
   */
  renderFeed(t, monoFont, cx) {
    const { visible, start, maxScroll } = this.currentFeedLayout();
    if (visible.length === 0) return this.renderEmptyFeed(t);
    const scrollY = this.pinned ? maxScroll : Math.max(0, Math.min(maxScroll, this.scrollY || 0));
    this.scrollY = scrollY;
    this.scrollFromBottom = Math.max(0, maxScroll - scrollY);

    const children = [];
    const canFetchTranscript =
      Boolean(this.transcript?.hasEarlier) && !this.demo && !this.hasFrozenGenerations();
    // Live switch notices before a session exists are not screen history.
    const onlyNotices = this.blocks.every((block) => block.type === "notice");
    const canFetchCli =
      !this.transcript?.path &&
      !this.transcript?.sessionId &&
      !this._cliExhausted &&
      !this.demo &&
      !onlyNotices &&
      !this.hasFrozenGenerations();
    const hasEarlierRow = start > 0 || canFetchTranscript || canFetchCli;
    if (start > 0) children.push(this.renderLoadEarlier(t, cx, "memory"));
    else if (canFetchTranscript) children.push(this.renderLoadEarlier(t, cx, "transcript"));
    else if (canFetchCli) children.push(this.renderLoadEarlier(t, cx, "cli"));

    const stickyTop = hasEarlierRow ? Math.max(8, 48 - scrollY) : 8;
    // Each preceding row contributes to the prompt's position. Wait for its
    // actual height so wrapped replies cannot shift the visibility boundary.
    let rowTop = FEED_TOP_PADDING + (hasEarlierRow ? this._feedRowHeights.get(LOAD_EARLIER_ROW) : 0);
    const bounds = visible.map((block) => {
      const top = rowTop;
      rowTop += this._feedRowHeights.get(block.ekey);
      return { top, bottom: rowTop };
    });
    // The right-click menu is placed from these content coordinates.
    this._feedBounds = new Map(visible.map((block, i) => [block.ekey, bounds[i]]));
    const sticky = stickyUserForViewport(visible, {
      scrollY,
      viewportHeight: this._feedHeight,
      rowBounds: bounds,
      history: this.blocks,
      windowStart: start,
    });
    const stickyLabel = sticky ? stickyUserLabel(sticky.block) : "";
    // Scrolled into a turn whose prompt is not loaded (no prompt starts above
    // the reading line): the next poll pages earlier rows in, so the pill and
    // the rail can name it. A row not measured yet waits for its height.
    const readingLine = scrollY + Math.max(0, this._feedHeight) * 0.3;
    this._promptMissing =
      Boolean(this.readingBlocks) &&
      !this.blocks.slice(0, start).some((b) => b?.type === "user" && stickyUserLabel(b)) &&
      !visible.some((b, i) => b?.type === "user" && stickyUserLabel(b) && !(bounds[i]?.top > readingLine));
    const outline = this.demo && !this.blocks.length ? [] : promptOutline(this.blocks);
    const showOutline = outline.length >= 2;
    const currentKeyValue = () => showOutline
      ? currentPromptKey(visible, bounds, {
          scrollY,
          viewportHeight: this._feedHeight,
          pinned: this.pinned,
          history: this.blocks,
          windowStart: start,
        })
      : null;
    const currentKey = currentKeyValue();
    if (this._probeOn) {
      this._probe = {
        scrollY,
        maxScroll,
        viewportHeight: this._feedHeight,
        pinned: this.pinned,
        frozen: Boolean(this.readingBlocks),
        windowStart: start,
        history: this.blocks.length,
        pill: sticky ? { label: stickyLabel.slice(0, 80), ekey: sticky.block.ekey, offset: sticky.offset } : null,
        rail: outline.map((o) => ({ ekey: o.block.ekey, label: o.label.slice(0, 50), current: o.block.ekey === currentKey })),
        users: visible
          .map((b, i) => ({ b, i }))
          .filter(({ b }) => b.type === "user")
          .map(({ b, i }) => ({ ekey: b.ekey, label: stickyUserLabel(b).slice(0, 50), top: bounds[i]?.top, bottom: bounds[i]?.bottom })),
        unmeasured: visible.filter((b) => !(this._feedRowHeights.get(b.ekey) > 0)).length,
        duplicateEkeys: visible.length - new Set(visible.map((b) => b.ekey)).size,
      };
    }
    children.push(div().w_full().h(FEED_TOP_PADDING));
    for (let i = 0; i < visible.length; i++) {
      children.push(this.feedRow(visible[i], t, monoFont));
    }
    children.push(div().w_full().h(24));

    return v_flex()
      .id("chat-feed-container")
      .relative()
      .on_mouse_down("left", (_e, cx) => this.markTerminalRead(cx))
      .flex_1()
      .min_h(0)
      .child(
        div()
          .id("chat-feed-viewport")
          .flex_1()
          .min_h(0)
          .w_full()
          .relative()
          .overflow_hidden()
          .on_size_change((size, cx) => this.onFeedResize(size, cx))
          .on_scroll_wheel((e, cx) => this.onFeedWheel(e, cx))
          .child(
            v_flex()
              .id("chat-feed-content")
              .relative()
              .top(-scrollY)
              .w_full()
              .on_size_change((size, cx) => this.onContentResize(size, cx))
              .children(children)
          )
          .when(!this.pinned && (this.scrollFromBottom > 12 || this.hasPending), (el) => el.child(this.renderScrollPill(t, cx)))
          .when(sticky && stickyLabel, (el) =>
            el.child(this.renderStickyUserPill(sticky, stickyLabel, t, cx, stickyTop, showOutline ? 44 : 24))
          )
      )
      .when(this.status === "working", (el) => el.child(this.workingLine))
      // Over the feed but outside its viewport.
      .when(showOutline, (el) => el.child(this.renderPromptRail(outline, currentKey, t)))
      .when(Boolean(this.diffView), (el) => el.child(this.renderDiffView(t, monoFont)))
      .when(Boolean(this.handoffView), (el) => el.child(this.renderHandoffView(t, cx)))
      // The row actions menu sits here, over the feed: it is a sibling of the
      // clipped viewport and is painted after every row.
      .when(this.contextMenu?.anchor === "feed", (el) => el.child(this.renderFeedMenu(t, cx)));
  }

  /**
   * The row actions menu, drawn over the feed at the click (openContextMenu
   * keeps it on screen).
   * @param {any} t theme
   * @param {any} cx
   */
  renderFeedMenu(t, cx) {
    const menu = this.contextMenu;
    if (!menu) return null;
    return div()
      .id("chat-context-menu-anchor")
      .absolute()
      .left(menu.x)
      .top(menu.y)
      .child(this.renderContextMenu(t, cx));
  }

  /**
   * The "Working · <what it is doing>" line under the feed, in the same column
   * as the rows. Shown only while the agent works.
   * @param {any} t theme
   */
  renderWorkingBar(t) {
    const label = this.activeDetail ? `Working · ${this.activeDetail}` : "Working...";
    return workingBar(t, label, this._shown);
  }

  renderEmptyFeed(t) {
    const agent = findAgent(this.terminal);
    const agnosticHarness = this.agnostic ? this.stagedSelection?.harness || this.activeHarness() : "";
    const agnosticMeta = agnosticHarness ? getHarness(agnosticHarness) : null;
    const agentName = this.agnostic
      ? agnosticMeta?.label || (this.terminal ? agentDisplayName(agent, this.terminal) : "New conversation")
      : agentDisplayName(agent, this.terminal);
    const wsName = this.workspaceName();

    return v_flex()
      .id("chat-empty-feed")
      .on_mouse_down("left", (_e, cx) => this.markTerminalRead(cx))
      .flex_1()
      .min_h(0)
      .items_center()
      .justify_center()
      .gap(12)
      .child(iconFor(agent?.program, 32, t.dim))
      .child(
        div()
          .text_size(20)
          .font_semibold()
          .text_color(t.foreground)
          .child(`${agentName} · ${wsName}`)
      )
      .child(
        div()
          .text_size(13)
          .text_color(t.dim)
          .child(
            this.terminal && this._readFor !== this.terminal
              ? "Loading conversation…"
              : this.status === "blocked" || this.screenChoice()
              ? "The agent is waiting on the prompt below."
              : "Send a message to start the conversation."
          )
      );
  }

  /**
   * Watches the screen footer (Antigravity, Codex) for a model or effort
   * switch and keeps "Model set to …" / "Effort set to …" notices for it. The
   * notices live only until the next user turn reaches the transcript, which
   * by then carries the switch itself.
   * @param {Array<object>} blocks transcript blocks of this poll
   * @param {{model?: string|null, effort?: string|null}|null} seen footer reading
   * @returns {boolean} true when the live notices changed
   */
  trackScreenSwitch(blocks, seen) {
    const users = blocks.filter((block) => block.type === "user").length;
    let state = this._screenSwitch;
    if (!state || state.terminal !== this.terminal) {
      state = this._screenSwitch = { terminal: this.terminal, model: null, effort: null, users, notices: [] };
    }
    let changed = false;
    if (users !== state.users) {
      state.users = users;
      if (state.notices.length) {
        state.notices = [];
        changed = true;
      }
    }
    // An unreadable footer (picker open, redraw) is not a switch.
    if (!seen?.model) return changed;
    const effort = seen.effort ? String(seen.effort).toLowerCase() : null;
    if (state.model && seen.model.toLowerCase() !== state.model.toLowerCase()) {
      state.notices.push({ type: "notice", tone: "info", text: `Model set to ${seen.model}` });
      changed = true;
    } else if (state.model && effort && effort !== state.effort) {
      state.notices.push({ type: "notice", tone: "info", text: `Effort set to ${effort}` });
      changed = true;
    }
    state.model = seen.model;
    state.effort = effort;
    return changed;
  }

  /** `{ model, effort }` display names; either may be null when it cannot be told. */
  currentModelInfo() {
    // A demo has no terminal behind it; the composer still names a model so
    // the preview looks like a real session.
    if (this.demo) {
      const seam = this.blocks.findLast((block) => block.type === "seam");
      return { model: seam?.toModel || "Claude Opus 5.5", effort: "high" };
    }
    const agent = findAgent(this.terminal);
    const app = agentApp(agent);
    if (app === "codex") {
      const state = this.currentCodexModelInfo();
      const known = this.codexModels.find((m) => m.slug === state?.model);
      return { model: known?.display_name || state?.model || null, effort: effortLabel(state?.effort) };
    }
    if (app === "claude-code") {
      const seen = parseScreenModel(this.rawText, "claude-code");
      const tr = this.transcript instanceof ClaudeTranscript && this.transcript.terminal === this.terminal
        ? this.transcript
        : null;
      const pending = this.activeClaudePending();
      const pendingModel = pending?.model
        ? this.claudeModels.find((m) => m.id === pending.model)?.label || claudeModelLabel(pending.model, this.claudeModels)
        : null;
      return {
        model: pendingModel || claudeModelLabel(tr?.model, this.claudeModels) || seen?.model || null,
        effort: effortLabel(pending?.effort || tr?.effort || seen?.effort),
      };
    }
    if (app === "antigravity" || app === "agy") {
      const tr = this.transcript instanceof AntigravityTranscript && this.transcript.terminal === this.terminal
        ? this.transcript
        : null;
      const agyScreen = parseScreenModel(this.rawText, "antigravity");
      const families = groupAntigravityModels(this.agyModels);
      if (this.agyPendingModel?.terminal === this.terminal) {
        const pending = this.agyPendingModel;
        const parsed = parseAntigravityModel(pending.id);
        const fam = families.find((f) => f.id === parsed.familyId || f.id === pending.id);
        const pendingLabel = fam?.label || prettyModel(parsed.familyId) || pending.id;
        const screenMatches =
          Boolean(agyScreen?.model) &&
          agyScreen.model.toLowerCase() === pendingLabel.toLowerCase() &&
          (!parsed.effort || (agyScreen.effort || "").toLowerCase() === parsed.effort.toLowerCase());
        const expired = Date.now() - (pending.at || 0) > 10_000;
        if ((tr && tr.model === pending.id) || screenMatches || expired) {
          this.agyPendingModel = null;
        } else {
          return {
            model: pendingLabel,
            effort: effortLabel(parsed.effort || tr?.effort || null),
          };
        }
      }
      if (agyScreen?.model) {
        return { model: agyScreen.model, effort: effortLabel(agyScreen.effort) };
      }
      if (tr?.model) {
        const parsed = parseAntigravityModel(tr.model);
        const fam = families.find(
          (f) => f.id === parsed.familyId || f.id === tr.model || f.label.toLowerCase() === tr.model.toLowerCase()
        );
        return {
          model: fam?.label || prettyModel(parsed.familyId) || tr.model,
          effort: effortLabel(parsed.effort || tr.effort),
        };
      }
      return { model: null, effort: null };
    }
    if (app === "opencode") {
      const tr = this.transcript instanceof OpenCodeTranscript && this.transcript.terminal === this.terminal
        ? this.transcript
        : null;
      const known = this.currentOpenCodeModel();
      const seen = this.openCodeFooter();
      // Before the first session row exists the TUI footer is the only
      // source; it names the model as "<name> <provider>", so resolve it
      // against the catalogue instead of showing the raw label.
      const model = known?.name || tr?.modelLabel || seen?.model || null;
      if (!model) return { model: null, effort: null };
      return { model, effort: effortLabel(tr?.effort || seen?.effort) };
    }
    if (app === "copilot") {
      const tr = this.transcript instanceof CopilotTranscript && this.transcript.terminal === this.terminal
        ? this.transcript
        : null;
      const seen = parseScreenModel(this.rawText, "copilot");
      const state = this.copilotModelState?.terminal === this.terminal ? this.copilotModelState : null;
      const model = seen?.model || state?.model || tr?.modelLabel || null;
      const stateEffort =
        state && (!model || copilotModelId(state.model) === copilotModelId(model)) ? state.effort : null;
      const effort = seen?.effort || stateEffort || tr?.effort || null;
      return { model, effort: effortLabel(effort) };
    }
    const seen = parseScreenModel(this.rawText, app || "");
    return { model: seen?.model || null, effort: effortLabel(seen?.effort) };
  }

  /** Returns the current Codex terminal snapshot without reading another terminal’s cache. */
  currentCodexScreen() {
    return this.codexModelScreen?.terminal === this.terminal ? this.codexModelScreen.text : this.rawText;
  }

  /** Uses the live Codex state because the transcript reflects the last turn. */
  currentCodexModelInfo() {
    const screen = this.currentCodexScreen();
    const live = codexScreenModel(screen, this.codexModels);
    if (live) return live;
    const tr = this.transcript;
    if (tr instanceof CodexTranscript && tr.terminal === this.terminal && tr.model) {
      const known = this.codexModels.find((m) => m.slug === tr.model);
      return { model: tr.model, effort: tr.effort || known?.default_reasoning_level || null };
    }
    return parseScreenModel(screen, "codex");
  }

  /** The model's display name, or null when it cannot be told. */
  currentModel() {
    return this.currentModelInfo().model;
  }

  /** Closes the model menu, drops a staged model, and clears the search query. */
  closeModelMenu() {
    this.modelMenuOpen = false;
    this.modelListOpen = false;
    this.pendingModel = null;
    this._effortDragging = false;
    this.modelSearch?.set_value("");
  }

  /** A press outside the model popover closes it, like any popup. */
  dismissModelMenu(cx) {
    if (!this.modelMenuOpen) return;
    this._menuDismissedAt = Date.now();
    this.closeModelMenu();
    cx.notify();
  }

  /**
   * Whether a trigger click is just the release of the press that dismissed
   * the menu. Consumes the mark so the next click opens it again.
   */
  consumeMenuDismissal() {
    if (!this._menuDismissedAt || Date.now() - this._menuDismissedAt > 300) return false;
    this._menuDismissedAt = 0;
    return true;
  }

  /** Opens the model control on the effort slider, fresh from the current model. */
  openModelMenu(cx) {
    this.modelMenuOpen = true;
    this.modelListOpen = false;
    this.pendingModel = null;
    this.pickerOpen = false;
    this.sessionMenuOpen = false;
    if (this.unifiedPickerEnabled()) {
      const machine = this.catalogMachine();
      this.loadRecentSelections(cx, machine);
      if (this.catalogLoadedFor !== machine) this.initUnifiedCatalog(cx);
      else this.refreshUnifiedCatalog(cx, false);
    } else {
      this.refreshModels(cx);
    }
    this.syncEffortSlider();
  }

  /** Swaps the control to the searchable model list and focuses its search. */
  openModelList(cx) {
    this.modelListOpen = true;
    const showSearch = this.unifiedPickerEnabled()
      ? this.unifiedShowSearch()
      : this.modelPickerContext().showSearch;
    if (showSearch) {
      // The search input mounts on the next frame; focus it once it is there.
      cx.timer.after(30, (cx) => {
        if (this.modelListOpen) this.modelSearch.focus();
        cx.notify();
      });
    }
    cx.notify();
  }

  /** Whether the unified search box is shown. */
  unifiedShowSearch() {
    const count = Array.isArray(this.catalog?.entries) ? this.catalog.entries.length : 0;
    return count > MODEL_SEARCH_THRESHOLD;
  }

  /** Effort stops of the unified picker's current (or staged) catalog entry. */
  unifiedEffortChoices() {
    if (this.demo) return this.effortChoices();
    const selection = this.currentUnifiedSelection();
    const entry = selection ? this.findCatalogEntry(selection) : null;
    let ids = Array.isArray(entry?.efforts) ? entry.efforts.slice() : [];
    let currentId = selection?.effort ? String(selection.effort).toLowerCase() : null;
    if (!currentId && entry?.defaultEffort) currentId = String(entry.defaultEffort).toLowerCase();
    if (!currentId && ids.includes("default")) currentId = "default";
    ids = [...new Set(ids.filter(Boolean).map(String))];
    const currentIndex = resolveEffortIndex(ids, currentId);
    const options = ids.map((id) => ({
      id,
      label: effortLabel(id) || id,
      note: id === "default" ? "Model default" : null,
    }));
    return { options, currentId: options[currentIndex]?.id ?? null, currentIndex };
  }

  /** Stages a model from the unified list (no command, API call, or spawn yet). */
  stageUnifiedEntry(entry, cx, preferredEffort = null) {
    const base = selectionFromEntry(entry);
    if (!base) return;
    const wantedEffort = preferredEffort
      ? (entry.efforts || []).find(
          (id) => String(id).toLowerCase() === String(preferredEffort).toLowerCase()
        )
      : null;
    const previous = this.currentUnifiedSelection();
    if (wantedEffort) {
      base.effort = String(wantedEffort);
    } else if (
      previous &&
      previous.harness === base.harness &&
      previous.modelId === base.modelId &&
      previous.effort &&
      (entry.efforts || []).includes(previous.effort)
    ) {
      base.effort = previous.effort;
    }
    this._selectionTouched = true;
    this.stagedSelection = base;
    this.modelSearch?.set_value("");
    const { options } = this.unifiedEffortChoices();
    if (options.length <= 1) {
      this.closeModelMenu();
    } else {
      this.modelListOpen = false;
      this.syncEffortSlider();
    }
    cx.notify();
  }

  /** Stages an effort stop in the unified picker (no runtime switch until Enter). */
  stageUnifiedEffort(choice, cx) {
    const base = this.currentUnifiedSelection();
    if (!base || !choice) return;
    this._selectionTouched = true;
    this.stagedSelection = {
      ...base,
      effort: choice.id,
      modelLabel: base.modelLabel || base.modelId || "",
    };
    this.closeModelMenu();
    cx.notify();
  }

  /** Returns from the model list to the effort slider, keeping a staged model. */
  backToEffort(cx) {
    this.modelListOpen = false;
    this.syncEffortSlider();
    cx.notify();
  }

  /**
   * The model catalogue facts the control renders from: which harness is
   * connected, its live model and effort, and the entries the list offers.
   */
  modelPickerContext() {
    const agent = findAgent(this.terminal);
    const term = terminals().find((x) => x.address === this.terminal);
    const agentName = agent?.title || agent?.program?.name || term?.name || this.terminal || "No agent";
    const app = agentApp(agent);
    const isClaude = app === "claude-code";
    const isOpenCode = app === "opencode";
    const isCodex = app === "codex";
    const isAntigravity = app === "antigravity" || app === "agy";
    const isCopilot = app === "copilot";

    const currentModelInfo = this.currentModelInfo();
    const currentModelName = currentModelInfo.model;
    const currentEffort = currentModelInfo.effort;

    const agyFamilies = isAntigravity ? groupAntigravityModels(this.agyModels) : [];
    // Use the composer selection so a transcript worker cannot override the live preset.
    const currentAgyFamily = currentModelName
      ? agyFamilies.find((family) => family.label === currentModelName || family.id === currentModelName)
      : agyFamilies[0];

    const currentClaudeRawId =
      (isClaude && this.activeClaudePending()?.model) ||
      (this.transcript instanceof ClaudeTranscript && this.transcript.terminal === this.terminal
        ? this.transcript.model
        : null);
    const currentClaudeModel = isClaude
      ? findClaudeModel(currentClaudeRawId, this.claudeModels) ||
        this.claudeModels.find(
          (m) => currentModelName && (m.label === currentModelName || currentModelName.includes(m.label))
        ) ||
        this.claudeModels[0] ||
        null
      : null;

    const codexState = isCodex ? this.currentCodexModelInfo() : null;
    const currentCodexModel = this.codexModels.find((m) => m.slug === codexState?.model);
    const hasCodexCatalogue = this.codexCatalogueVersion?.terminal === this.terminal;
    const codexInline = isCodex && hasCodexCatalogue &&
      codexSupportsInlineModel(this.currentCodexScreen(), this.codexCatalogueVersion.value);

    const totalModelCount = isClaude
      ? this.claudeModels.length
      : isOpenCode
      ? this.models.length
      : codexInline
      ? this.codexModels.length
      : isCopilot
      ? this.copilotModels.length
      : isAntigravity
      ? agyFamilies.length
      : 0;
    const showSearch = totalModelCount > MODEL_SEARCH_THRESHOLD;
    const searchQuery = showSearch ? (this.modelSearch?.value() || "").trim() : "";

    const ocModel = isOpenCode ? this.currentOpenCodeModel() : null;
    const currentCopilotId = isCopilot ? copilotModelId(currentModelName) : "";
    const currentCopilotModel = isCopilot
      ? this.copilotModels.find(
          (m) =>
            m.id === currentCopilotId ||
            m.label === currentModelName ||
            (m.id === "auto" && currentCopilotId === "copilot-fusion")
        ) || null
      : null;

    return {
      agent,
      term,
      agentName,
      app,
      isClaude,
      isOpenCode,
      isCodex,
      isAntigravity,
      isCopilot,
      currentModelName,
      currentEffort,
      agyFamilies,
      currentAgyFamily,
      currentClaudeModel,
      codexState,
      currentCodexModel,
      codexInline,
      totalModelCount,
      showSearch,
      searchQuery,
      ocModel,
      currentCopilotModel,
    };
  }

  /**
   * The effort stops of the model the control points at (the staged model
   * when one was picked), low to high, and the stop the current choice is on.
   * @returns {{options: Array<{id: string, label: string, note: string|null}>, currentId: string|null, currentIndex: number}}
   */
  effortChoices(ctx = this.modelPickerContext()) {
    if (this.demo) {
      const options = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
        id,
        label: effortLabel(id),
        note: null,
      }));
      return { options, currentId: "high", currentIndex: 2 };
    }
    const pending = this.pendingModel;
    let ids = [];
    if (pending) {
      if (pending.app === "opencode") ids = ["default", ...(pending.entry?.variants || []).map((v) => v.id)];
      else if (pending.app === "claude-code") ids = (pending.entry?.efforts || []).slice();
      else if (pending.app === "codex") {
        ids = (pending.entry?.supported_reasoning_levels || []).map((l) => l?.effort).filter(Boolean);
      } else if (pending.app === "copilot") ids = (pending.entry?.efforts || []).slice();
      else if (pending.app === "antigravity") ids = (pending.family?.efforts || []).slice();
    } else if (ctx.isOpenCode) {
      ids = ctx.ocModel?.variants?.length
        ? ["default", ...ctx.ocModel.variants.map((v) => v.id)]
        : [];
    } else if (ctx.isClaude) {
      ids = (ctx.currentClaudeModel?.efforts || []).slice();
    } else if (ctx.isCodex && ctx.codexInline) {
      ids = (ctx.currentCodexModel?.supported_reasoning_levels || []).map((l) => l?.effort).filter(Boolean);
    } else if (ctx.isCopilot) {
      ids = (ctx.currentCopilotModel?.efforts || []).slice();
    } else if (ctx.isAntigravity) {
      ids = (ctx.currentAgyFamily?.efforts || []).slice();
    }
    // A catalogue can repeat a level (or the default alias); keep the order.
    ids = [...new Set(ids.filter(Boolean).map(String))];
    let currentId = ctx.currentEffort ? String(ctx.currentEffort).toLowerCase() : null;
    if (
      (pending ? pending.app === "opencode" : ctx.isOpenCode) &&
      ids.includes("default") &&
      !ids.includes(currentId)
    ) {
      currentId = "default";
    }
    const currentIndex = resolveEffortIndex(ids, currentId);
    const options = ids.map((id) => ({
      id,
      label: effortLabel(id) || id,
      note: id === "default" ? "Model default" : null,
    }));
    return { options, currentId: options[currentIndex]?.id ?? null, currentIndex };
  }

  /** Puts the effort slider on the choice the control is currently showing. */
  syncEffortSlider() {
    if (!this.effortSlider) return;
    const { options, currentIndex } = this.unifiedPickerEnabled()
      ? this.unifiedEffortChoices()
      : this.effortChoices();
    // set_value runs synchronously; the flag keeps its change event from
    // counting as a drag and freezing later catalogue syncs.
    this._syncingSlider = true;
    this.effortSlider.set_value(sliderValueForEffort(currentIndex, options.length));
    this._syncingSlider = false;
  }

  /** Releases the slider on a stop: applies the effort, or the staged model and effort together. */
  commitEffortSlider(value, cx) {
    const { options } = this.unifiedPickerEnabled()
      ? this.unifiedEffortChoices()
      : this.effortChoices();
    if (options.length === 0) return;
    this.commitEffortIndex(effortIndexFromSlider(value, options.length), cx);
  }

  /**
   * A plain click on the thumb (a press with no drag) applies the stop it
   * shows, as a release on the track does. A drag already committed on release.
   */
  clickEffortThumb(index, cx) {
    if (this._effortMoved) return;
    this.commitEffortIndex(index, cx);
  }

  /** Applies one effort stop, from the slider release or a tick label. */
  commitEffortIndex(index, cx) {
    const unified = this.unifiedPickerEnabled();
    const { options } = unified ? this.unifiedEffortChoices() : this.effortChoices();
    const choice = options[index];
    if (!choice) return;
    if (unified) {
      this.stageUnifiedEffort(choice, cx);
      return;
    }
    if (this.pendingModel) this.applyPendingModel(choice, cx);
    else this.applyEffortChoice(choice, cx);
  }

  /** Applies an effort to the model already selected in the harness. */
  applyEffortChoice(choice, cx) {
    if (this.demo) {
      this.closeModelMenu();
      cx.notify();
      return;
    }
    const ctx = this.modelPickerContext();
    const current = ctx.currentEffort ? String(ctx.currentEffort).toLowerCase() : null;
    if (current && choice.id.toLowerCase() === current) {
      // Released on the stop already in use: nothing to send.
      this.closeModelMenu();
      cx.notify();
      return;
    }
    if (ctx.isOpenCode) {
      if (ctx.ocModel) this.switchOpenCodeModel(ctx.ocModel, cx, choice.id === "default" ? null : choice.id);
    } else if (ctx.isCodex) {
      if (ctx.currentCodexModel) this.switchCodexModel(ctx.currentCodexModel, choice.id, cx, true);
    } else if (ctx.isCopilot) {
      if (ctx.currentCopilotModel) this.switchCopilotModel(ctx.currentCopilotModel, choice.id, cx);
    } else if (ctx.isAntigravity) {
      const family = ctx.currentAgyFamily;
      const target =
        family?.variants?.[choice.id] ||
        family?.variants?.medium ||
        Object.values(family?.variants || {})[0];
      if (target) this.switchAntigravityModel(target, cx);
    } else {
      this.chooseModel(`/effort ${choice.id}`, cx);
    }
  }

  /**
   * Takes a model from the list. Models with effort stops are staged until
   * the slider is released; the rest apply at once with their default.
   */
  pickModel(entry, cx) {
    if (entry.app === "native") {
      this.chooseModel(entry.command, cx);
      return;
    }
    this.modelSearch?.set_value("");
    this.pendingModel = entry;
    const { options, currentIndex } = this.effortChoices();
    if (options.length <= 1) {
      this.applyPendingModel(options[currentIndex] || { id: null }, cx);
      return;
    }
    this.modelListOpen = false;
    this.syncEffortSlider();
    cx.notify();
  }

  /** Sends the staged model and the released effort to the harness together. */
  applyPendingModel(choice, cx) {
    const pending = this.pendingModel;
    if (!pending) return;
    this.pendingModel = null;
    if (pending.app === "opencode" && pending.entry) {
      this.switchOpenCodeModel(pending.entry, cx, choice.id === "default" ? null : choice.id);
    } else if (pending.app === "codex" && pending.entry) {
      this.switchCodexModel(pending.entry, choice.id, cx);
    } else if (pending.app === "copilot" && pending.entry) {
      this.switchCopilotModel(pending.entry, choice.id, cx);
    } else if (pending.app === "antigravity" && pending.family) {
      const target =
        pending.family.variants?.[choice.id] ||
        pending.family.variants?.medium ||
        Object.values(pending.family.variants || {})[0] ||
        pending.family.id;
      this.switchAntigravityModel(target, cx);
    } else if (pending.app === "claude-code" && pending.entry) {
      this.switchClaudeModel(pending.entry.id, choice.id, cx);
    }
  }

  /**
   * Sends Claude the chosen model and effort in order. Both are shown
   * optimistically until the transcript confirms them.
   */
  switchClaudeModel(modelId, effortId, cx) {
    if (!this.beginModelSelection(cx)) return Promise.resolve(false);
    this.setClaudePending(`/model ${modelId}`);
    if (effortId) this.setClaudePending(`/effort ${effortId}`);
    const terminal = this.terminal;
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          await this.sendTextToTerminal(`/model ${modelId}`);
          if (effortId) {
            // Claude applies the first command before it takes the next.
            await new Promise((resolve) => cx.timer.after(350, resolve));
            if (this.terminal !== terminal) return;
            await this.sendTextToTerminal(`/effort ${effortId}`);
          }
          await this.update(cx);
          // Re-read quickly instead of waiting for the 1 s poll.
          for (let i = 0; i < 6 && this.claudePending; i++) {
            await new Promise((resolve) => cx.timer.after(300, resolve));
            await this.update(cx);
          }
        } catch (err) {
          this.flashNotice(err, cx);
        } finally {
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /** Switches Antigravity's model optimistically and sends `/model <id>`. */
  switchAntigravityModel(targetId, cx) {
    if (this.terminal && targetId) {
      this.agyPendingModel = { terminal: this.terminal, id: targetId, at: Date.now() };
    }
    return this.chooseModel(`/model ${targetId}`, cx);
  }

  /** Closes the picker and refuses while an image message is being typed. */
  beginModelSelection(cx) {
    this.closeModelMenu();
    cx.notify();
    if (!this.terminal || this.codexSwitching || this.copilotSwitching) return false;
    // Its command would land in the message being typed.
    if (this._sendingAttachments) {
      this.flashNotice("Still attaching files, try again in a moment", cx);
      return false;
    }
    return true;
  }

  /** Remembers a Claude `/model` or `/effort` choice so the UI shows it before the transcript confirms. */
  setClaudePending(command) {
    const m = /^\/(model|effort)\s+(\S+)$/.exec(command);
    const tr = this.transcript;
    if (!m || !this.terminal || !(tr instanceof ClaudeTranscript)) return;
    const prev = this.claudePending?.terminal === this.terminal ? this.claudePending : {};
    this.claudePending = {
      terminal: this.terminal,
      model: prev.model,
      effort: prev.effort,
      [m[1]]: m[2],
      base: { model: tr.model, effort: tr.effort },
      at: Date.now(),
    };
  }

  /** The pending Claude choice, or null once confirmed by the transcript or after 10 s. */
  activeClaudePending() {
    const p = this.claudePending;
    if (!p) return null;
    const tr = this.transcript instanceof ClaudeTranscript && this.transcript.terminal === p.terminal ? this.transcript : null;
    // Every requested field must have moved: a two-step model+effort switch
    // must not drop its effort as soon as the model lands.
    const confirmed =
      Boolean(tr) &&
      (!p.model || tr.model !== p.base.model) &&
      (!p.effort || tr.effort !== p.base.effort);
    if (p.terminal !== this.terminal || confirmed || Date.now() - p.at > 10_000) {
      this.claudePending = null;
      return null;
    }
    return p;
  }

  /** Switches models the way the agent itself does: a slash command typed into it. */
  chooseModel(command, cx) {
    if (!this.beginModelSelection(cx)) return Promise.resolve(false);
    this.setClaudePending(command);
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          await this.sendTextToTerminal(command);
          await this.update(cx);
          // Claude confirms in its transcript a moment later: re-read quickly instead of waiting for the 1 s poll.
          for (let i = 0; i < 6 && this.claudePending; i++) {
            await new Promise((resolve) => cx.timer.after(300, resolve));
            await this.update(cx);
          }
        } catch (err) {
          this.flashNotice(err, cx);
        } finally {
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /**
   * Applies a session-only Codex choice using the inline `/model` command.
   * @param {object} model Codex app-server catalogue entry
   * @param {string|null} effort
   * @param {any} cx
   * @param {boolean} [effortOnly=false] Keep the model already selected in Codex.
   */
  switchCodexModel(model, effort, cx, effortOnly = false) {
    if (!this.beginModelSelection(cx)) return Promise.resolve(false);
    const terminal = this.terminal;
    const models = this.codexModels;
    this.codexSwitching = true;
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          const text = await applyCodexModel({
            model,
            models,
            effort,
            effortOnly,
            wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
            send: (command) => this.sendTextToTerminal(command, { terminal }),
            read: async () => {
              const res = await hcOrThrow(["read", terminal, "--lines", "0", "--json"]);
              return JSON.parse(res.stdout)?.text || "";
            },
          });
          if (this.terminal === terminal) {
            this.codexModelScreen = { terminal, text };
            await this.update(cx);
          }
        } catch (err) {
          if (this.terminal === terminal) this.flashNotice(err, cx);
        } finally {
          this.codexSwitching = false;
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /**
   * Applies a session-only Copilot model and/or reasoning effort choice.
   * @param {object} model Copilot ACP catalogue entry
   * @param {string|null} effort
   * @param {any} cx
   */
  switchCopilotModel(model, effort, cx) {
    if (!this.beginModelSelection(cx)) return Promise.resolve(false);
    const terminal = this.terminal;
    this.copilotSwitching = true;
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          const text = await applyCopilotModel({
            model,
            effort,
            wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
            keys: (ks) => hcOrThrow(["keys", terminal, ...ks]),
            send: (command) => this.sendTextToTerminal(command, { terminal }),
            read: async () => (await this.readLiveScreen(terminal)) || "",
          });
          if (this.terminal === terminal) {
            this.copilotModelState = { terminal, model: model.label, effort: effort || null };
            if (text) this.rawText = text;
            await this.update(cx);
          }
        } catch (err) {
          if (this.terminal === terminal) this.flashNotice(err, cx);
        } finally {
          this.copilotSwitching = false;
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /** Discovers models for the current terminal, caching successful queries for a minute. */
  refreshModels(cx, force = false) {
    const terminal = this.terminal;
    if (this.modelsLoading) return;
    if (this.modelsTerminal !== terminal) {
      this.modelsTerminal = terminal;
      this.modelsAt = 0;
    }
    const age = Date.now() - this.modelsAt;
    const app = agentApp(findAgent(terminal));
    if (!app) return;
    const retryDelay =
      (app === "codex" && this.codexCatalogueVersion?.terminal !== terminal) ||
      (app === "copilot" && this.copilotModels.length === 0)
        ? 5_000
        : 60_000;
    if (!force && this.modelsAt && age < retryDelay) return;
    this.modelsLoading = true;
    cx.notify();
    const on = terminalMachine(this.terminal) ?? spaces().find((s) => s.active)?.machine ?? null;
    cx.spawn(async (cx) => {
      try {
        if (app === "claude-code") {
          const cmd =
            'printf \'{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}\\n\' | claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --bare 2>/dev/null';
          const res = await exec("sh", ["-lc", cmd], { on });
          if (res.code === 0 && res.stdout) {
            const parsed = parseClaudeModelsResponse(res.stdout);
            if (parsed.length > 0) this.claudeModels = parsed;
          }
        } else if (app === "opencode") {
          const [catalogue, providerList] = await Promise.all([
            exec("opencode", ["api", "GET", "/api/model"], { on }),
            exec("opencode", ["api", "GET", "/api/provider"], { on }),
          ]);
          if (catalogue.code === 0) {
            const data = JSON.parse(catalogue.stdout)?.data ?? [];
            this.models = data.filter((m) => !m.type || m.type === "chat");
          }
          if (providerList.code === 0) {
            const data = JSON.parse(providerList.stdout)?.data ?? [];
            this.providers = Object.fromEntries(data.map((p) => [p.id, p.name || p.id]));
          }
        } else if (app === "codex") {
          const res = await exec("sh", ["-lc", CODEX_MODEL_DISCOVERY], { on: terminalMachine(terminal), timeout: 10_000 });
          if (res.code === 0 && res.stdout && terminal === this.terminal) {
            const parsed = parseCodexModelsResponse(res.stdout);
            if (parsed.length > 0) {
              this.codexModels = parsed;
              this.codexCatalogueVersion = { terminal, value: codexAppServerVersion(res.stdout) };
            }
          }
        } else if (app === "copilot") {
          const res = await exec("sh", ["-lc", COPILOT_MODEL_DISCOVERY], { on: terminalMachine(terminal), timeout: 15_000 });
          if (res.code === 0 && res.stdout && terminal === this.terminal) {
            const parsed = parseCopilotModelsResponse(res.stdout);
            if (parsed.length > 0) this.copilotModels = parsed;
          }
        } else if (app === "antigravity" || app === "agy") {
          const res = await exec("sh", ["-lc", "agy models 2>/dev/null"], { on });
          if (res.code === 0 && res.stdout.trim()) {
            const parsed = parseAntigravityModelsOutput(res.stdout);
            if (parsed.length > 0) this.agyModels = parsed;
          }
        }
      } catch (_err) {
        // Keep the last good catalogue
      } finally {
        this.modelsLoading = false;
        if (terminal === this.terminal) this.modelsAt = Date.now();
        // A catalogue that landed while the control is open fills its stops,
        // unless the pointer is on the slider right now.
        if (terminal === this.terminal && this.modelMenuOpen && !this._effortDragging) this.syncEffortSlider();
        cx.notify();
      }
    });
  }

  /**
   * The model and effort in the OpenCode TUI footer. While a picker or the
   * command palette covers the screen the footer cannot be read; the last
   * reading of this terminal stands in so the composer never drops to "Model".
   * @returns {{model: string|null, effort: string|null}|null}
   */
  openCodeFooter() {
    // Render asks several times per frame; parse each screen text once.
    const cache = this._openCodeFooter;
    if (cache?.terminal === this.terminal && cache.text === this.rawText) return cache.seen;
    const parsed = parseScreenModel(this.rawText, "opencode");
    const seen = parsed?.model ? parsed : cache?.terminal === this.terminal ? cache.seen : null;
    this._openCodeFooter = { terminal: this.terminal, text: this.rawText, seen };
    return seen;
  }

  /** The catalogue entry of the OpenCode session's current model, or null. */
  currentOpenCodeModel() {
    const tr = this.transcript instanceof OpenCodeTranscript && this.transcript.terminal === this.terminal
      ? this.transcript
      : null;
    if (!tr && agentApp(findAgent(this.terminal)) !== "opencode") return null;
    if (tr?.model) {
      const exact =
        this.models.find((m) => m.modelID === tr.model && (!tr.provider || m.providerID === tr.provider)) ||
        this.models.find((m) => m.modelID === tr.model);
      if (exact) return exact;
    }
    // No session row yet (a fresh TUI): the footer still names the model and
    // the catalogue knows its variants, so effort stays selectable.
    const seen = this.openCodeFooter();
    return resolveOpenCodeModel(this.models, this.providers, tr?.model || seen?.model, tr?.provider || null);
  }

  /**
   * Switches an OpenCode session to a catalogue model through its server API.
   * Effort is the model's `variant`: pass one to change it, or leave it out to
   * keep the current effort when the new model offers it.
   * @param {any} model catalogue entry
   * @param {any} cx
   * @param {string|null} [variant]
   */
  switchOpenCodeModel(model, cx, variant) {
    if (variant === undefined) {
      // Before the first prompt there is no session row; the footer has it.
      const current =
        (this.transcript instanceof OpenCodeTranscript ? this.transcript.effort : null) || this.openCodeFooter()?.effort || null;
      variant = current && (model.variants || []).some((v) => v.id === current) ? current : null;
    }
    this.closeModelMenu();
    cx.notify();
    const session =
      this.transcript instanceof OpenCodeTranscript && this.transcript.terminal === this.terminal
        ? this.transcript.sessionId
        : null;
    if (!session) {
      return this.switchFreshOpenCodeModel(model, variant, cx);
    }
    const on = terminalMachine(this.terminal);
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          const body = JSON.stringify({ model: openCodeModelRef(model, variant) });
          const r = await exec("opencode", ["api", "--data", body, "POST", `/api/session/${session}/model`], { on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
          const name = model.name || model.modelID;
          this.notice = variant ? `${name} · ${effortLabel(variant)} selected` : `${name} selected`;
          cx.timer.after(2500, (cx) => {
            if (this.notice === `${name}${variant ? ` · ${effortLabel(variant)}` : ""} selected` || this.notice?.includes(name)) {
              this.notice = null;
              cx.notify();
            }
          });
          // The server accepted it: show it now. The next poll reads the same
          // values back from `session_v2` along with the switch notice.
          const tr = this.transcript;
          if (tr instanceof OpenCodeTranscript && tr.sessionId === session) {
            tr.model = model.modelID;
            tr.provider = model.providerID || null;
            tr.effort = variant || null;
          }
          cx.notify();
          cx.spawn(async (cx) => this.update(cx));
        } catch (err) {
          this.notice = `Could not switch model: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /**
   * Switches a fresh OpenCode TUI, which has no session for the API to address:
   * creates one with the model set and reopens the TUI on it.
   * @param {any} model catalogue entry
   * @param {string|null} variant effort, or null for the model default
   * @param {any} cx
   */
  switchFreshOpenCodeModel(model, variant, cx) {
    if (!this.beginModelSelection(cx)) return Promise.resolve(false);
    const terminal = this.terminal;
    if (this.openCodeAttaching.has(terminal)) return Promise.resolve(false);
    const on = terminalMachine(terminal);
    if (variant && !(model.variants || []).some((v) => v.id === variant)) variant = null;
    this.openCodeAttaching.add(terminal);
    this.notice = "Switching model…";
    cx.notify();
    // `kill` and `hc send` run beside the terminal; `exec` with no machine is local.
    const must = async (command, args) => {
      const r = await exec(command, args, { on });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `${command} exited ${r.code}`);
      return r.stdout.trim();
    };
    return new Promise((resolveDone) => {
      cx.spawn(async (cx) => {
        try {
          await attachOpenCodeSession({
            model,
            variant,
            wait: (ms) => new Promise((resolve) => cx.timer.after(ms, resolve)),
            get: async () => JSON.parse((await hcOrThrow(["get", terminal, "--json"])).stdout),
            read: async () => (await this.readLiveScreen(terminal)) || "",
            api: async (method, path, body) => {
              const out = await must("opencode", ["api", ...(body ? ["--data", JSON.stringify(body)] : []), method, path]);
              return out ? JSON.parse(out) : null;
            },
            stop: (pid) => must("kill", ["-TERM", String(pid)]),
            run: (line) =>
              on ? must("hc", ["send", "--", terminalLocalAddress(terminal), line]) : hcOrThrow(["send", "--", terminal, line]),
          });
          const name = model.name || model.modelID;
          this.flashNotice(variant ? `${name} · ${effortLabel(variant)} selected` : `${name} selected`, cx);
          cx.spawn(async (cx) => this.update(cx));
        } catch (err) {
          // Stays up: it may name the command that reopens the session.
          this.notice = `Could not switch model: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          this.openCodeAttaching.delete(terminal);
          cx.notify();
          resolveDone(true);
        }
      });
    });
  }

  /** The unified picker's compact effort popover: staging only, never applying. */
  renderUnifiedEffortControl(t, cx) {
    const selection = this.currentUnifiedSelection();
    const modelLabel = selection?.modelLabel || selection?.modelId || "Model";
    const harnessLabel =
      selection?.harnessLabel || (selection?.harness ? getHarness(selection.harness)?.label : null) || "";
    const providerLabel =
      [selection?.providerName, harnessLabel].filter(Boolean).filter((value, i, all) => all.indexOf(value) === i).join(" · ") ||
      "Choose a harness and model";
    const { options } = this.unifiedEffortChoices();
    const value = Number(this.effortSlider?.value()) || 0;
    const index = options.length ? effortIndexFromSlider(value, options.length) : -1;
    const active = options[index] || null;
    const hasEfforts = options.length > 0;

    const slider = hasEfforts
      ? Slider.new(this.effortSlider)
          .axis("horizontal")
          .w_full()
          .px(2)
          .child(
            SliderTrack.new(this.effortSlider)
              .flex()
              .items_center()
              .w_full()
              .h(28)
              .child(
                SliderIndicator.new(this.effortSlider)
                  .relative()
                  .w_full()
                  .h(8)
                  .rounded(4)
                  .bg(withAlpha(t.dim, "35"))
                  .range_style((fill) => fill.rounded(4).bg(t.accent))
                  .child(
                    SliderThumb.new(this.effortSlider)
                      .id("model-effort-thumb")
                      .start(false)
                      .size(20)
                      .rounded(10)
                      .ml(-10)
                      .mt(-6)
                      .bg(t.accent)
                      .border_2()
                      .border_color(t.raised)
                      .child(
                        // A SliderThumb drops on_click / on_mouse_down: only plain
                        // elements get input listeners. A transparent child
                        // catches the click, while mouse-down still bubbles to
                        // the thumb so dragging stays native.
                        div()
                          .size_full()
                          .on_mouse_down("left", () => {
                            this._effortMoved = false;
                          })
                          .on_click((_e, cx) => this.clickEffortThumb(index, cx))
                      )
                  )
              )
          )
      : null;

    return v_flex()
      .id("model-menu")
      .w(340)
      .max_w("100%")
      .rounded(16)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down_out((_e, cx) => this.dismissModelMenu(cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .p(8)
      .child(
        h_flex()
          .id("model-menu-model-row")
          .w_full()
          .items_center()
          .gap(8)
          .px(8)
          .py(7)
          .rounded(9)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openModelList(cx))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(modelLabel))
              .when(Boolean(providerLabel), (el) =>
                el.child(div().truncate().text_size(10.5).text_color(t.dim).child(providerLabel))
              )
          )
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Change"))
          .child(svg("mods/agent-chat/icons/chevron-right.svg").size(10).flex_none().text_color(t.dim))
      )
      .when(Boolean(this.stagedSelection), (el) =>
        el.child(
          h_flex()
            .mx(6)
            .mb(4)
            .px(8)
            .py(5)
            .rounded(7)
            .bg(withAlpha(t.accent, "14"))
            .items_center()
            .gap(6)
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(10.5)
                .text_color(t.accent)
                .child("Staged selection · applies when you press Enter on a prompt")
            )
        )
      )
      .child(
        v_flex()
          .w_full()
          .px(8)
          .pt(4)
          .pb(4)
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("REASONING EFFORT"))
              .when(Boolean(active), (el) =>
                el.child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(renderEffortGlyph(active.id, t, true))
                    .child(div().text_size(11.5).font_medium().text_color(t.accent).child(active.label))
                )
              )
          )
          .when(Boolean(slider), (el) => el.child(slider))
          .when(hasEfforts, (el) =>
            el.child(
              div()
                .relative()
                .w_full()
                .h(14)
                .children(
                  options.map((option, i) => {
                    const pct = sliderValueForEffort(i, options.length);
                    const label = div()
                      .id(`effort-stop-${option.id}`)
                      .absolute()
                      .top(0)
                      .cursor_pointer()
                      .text_size(9.5)
                      .text_color(i === index ? t.accent : t.dim)
                      .when(i === index, (x) => x.font_medium())
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx) => this.commitEffortIndex(i, cx))
                      .child(option.label);
                    if (i === 0) return label.left(0).text_left();
                    if (i === options.length - 1) return label.right(0).text_right();
                    return label.left(`${pct}%`).ml(-30).w(60).text_center();
                  })
                )
            )
          )
          .when(!hasEfforts, (el) =>
            el.child(
              div()
                .py(4)
                .text_size(11.5)
                .text_color(t.dim)
                .child(
                  this.catalogLoading
                    ? "Loading model details…"
                    : selection
                      ? "This model has no effort levels."
                      : "Open the model list to choose a harness and model."
                )
            )
          )
          .when(hasEfforts, (el) =>
            el.child(
              div()
                .text_size(10)
                .text_color(t.dim)
                .child(
                  this._effortDragging
                    ? "Release to stage"
                    : "Staged here; nothing is switched until you send"
                )
            )
          )
      );
  }

  /** The unified list grouped by harness (active first), with search and no dedup. */
  renderUnifiedModelList(t, cx, maxH) {
    const selection = this.currentUnifiedSelection();
    const activeHarness = selection?.harness || this.activeHarness();
    const showSearch = this.unifiedShowSearch();
    const query = showSearch ? (this.modelSearch?.value() || "").trim() : "";
    const groups = groupCatalogForPicker(this.catalog?.entries || [], { activeHarness, query });
    const row = (id, title, note, selected, onClick) =>
      h_flex()
        .id(id)
        .items_center()
        .gap(10)
        .px(10)
        .py(6)
        .rounded(8)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(
              div()
                .truncate()
                .text_size(12.5)
                .font_medium()
                .text_color(selected ? t.accent : t.foreground)
                .child(title)
            )
            .when(Boolean(note), (el) =>
              el.child(div().truncate().text_size(11).text_color(t.dim).child(note))
            )
        )
        .when(selected, (el) => el.child(svg("mods/agent-chat/icons/check.svg").size(13).text_color(t.accent)));

    const modelRows = [];
    const recent = query
      ? []
      : recentCatalogEntries(this.catalog?.entries || [], this.recentSelections || []);
    if (recent.length > 0) {
      modelRows.push(
        div()
          .px(10)
          .pt(6)
          .pb(2)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(svg("mods/agent-chat/icons/history.svg").size(12).text_color(t.dim))
              .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("RECENT"))
          )
      );
      for (const { entry, effort } of recent) {
        const harness = normalizeHarnessId(entry.harness) || entry.harness;
        const harnessLabel = getHarness(harness)?.label || entry.harnessLabel || harness;
        const provider =
          entry.providerName && entry.providerName !== harnessLabel ? entry.providerName : null;
        const detailId = entry.raw?.resolvedModel || (entry.id !== entry.label ? entry.id : null);
        const note = [harnessLabel, provider, detailId !== entry.label ? detailId : null]
          .filter(Boolean)
          .join(" · ");
        const selected = Boolean(
          selection &&
            normalizeHarnessId(selection.harness) === harness &&
            String(selection.modelId || "") === String(entry.id) &&
            (selection.providerID || null) === (entry.providerID || null)
        );
        const id = `model-recent-${harness}-${entry.providerID || "none"}-${entry.id}`;
        modelRows.push(
          row(id, entry.label || entry.id, note, selected, (_e, cx) =>
            this.stageUnifiedEntry(entry, cx, effort)
          )
        );
      }
      modelRows.push(div().mx(4).my(4).h(1).bg(withAlpha(t.border, "80")));
    }
    for (const group of groups) {
      const program =
        this.known.find(
          (candidate) =>
            normalizeHarnessId(candidate.key) === group.harness ||
            normalizeHarnessId(candidate.name) === group.harness
        ) || null;
      modelRows.push(
        div()
          .px(10)
          .pt(6)
          .pb(2)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .when(Boolean(program), (el) => el.child(iconFor(program, 12, t.accent)))
              .when(!program, (el) =>
                el.child(svg("mods/agent-chat/icons/bot.svg").size(12).text_color(t.dim))
              )
              .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(group.label))
              .child(
                div()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(t.background)
                  .text_size(9.5)
                  .text_color(group.active ? t.accent : t.dim)
                  .child(group.active ? "active" : group.harness)
              )
          )
      );
      for (const entry of group.entries) {
        const selected = Boolean(
          selection &&
            normalizeHarnessId(selection.harness) === group.harness &&
            String(selection.modelId || "") === String(entry.id) &&
            (selection.providerID || null) === (entry.providerID || null)
        );
        const detailId = entry.raw?.resolvedModel || (entry.id !== entry.label ? entry.id : null);
        const note = [entry.providerName, detailId !== entry.label ? detailId : null]
          .filter(Boolean)
          .join(" · ");
        const id = `model-${group.harness}-${entry.providerID || "none"}-${entry.id}`;
        modelRows.push(
          row(id, entry.label || entry.id, note, selected, (_e, cx) => this.stageUnifiedEntry(entry, cx))
        );
      }
    }

    if (modelRows.length === 0) {
      modelRows.push(
        div()
          .px(10)
          .py(12)
          .text_size(12)
          .text_color(t.dim)
          .child(
            query
              ? `No models match "${query}".`
              : this.catalogLoading
                ? "Loading models…"
                : "No models available yet."
          )
      );
    }

    return v_flex()
      .id("model-menu")
      .w(340)
      .max_w("100%")
      .max_h(maxH)
      .rounded(16)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down_out((_e, cx) => this.dismissModelMenu(cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(8)
          .px(12)
          .py(9)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("model-menu-back")
              .flex_none()
              .items_center()
              .gap(4)
              .px(6)
              .py(3)
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.backToEffort(cx))
              .child(div().text_size(13).text_color(t.dim).child("‹"))
              .child(div().text_size(11.5).text_color(t.dim).child("Effort"))
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(t.dim)
              .child(selection?.modelLabel || selection?.modelId || "Models")
          )
          .when(this.catalogLoading, (el) =>
            el.child(svg("mods/agent-chat/icons/refresh.svg").size(11).text_color(t.dim))
          )
      )
      .when(showSearch, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .items_center()
            .gap(6)
            .mx(8)
            .mt(8)
            .px(8)
            .h(28)
            .rounded(8)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .child(svg("mods/agent-chat/icons/search.svg").size(12).flex_none().text_color(t.dim))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .child(Input.new(this.modelSearch).w_full().text_size(12).text_color(t.foreground))
            )
            .when(Boolean(query), (bar) =>
              bar.child(
                div()
                  .id("model-search-clear")
                  .cursor_pointer()
                  .px(4)
                  .text_size(13)
                  .text_color(t.dim)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.modelSearch.set_value("");
                    cx.notify();
                  })
                  .child("×")
              )
            )
        )
      )
      .child(
        v_flex()
          .relative()
          .h(Math.min(320, Math.max(140, maxH - 86)))
          .child(
            v_flex()
              .id("model-menu-models-list")
              .size_full()
              .overflow_y_scroll()
              .p(8)
              .children(modelRows)
          )
          .child(
            Scrollbar.vertical("model-menu-models-list")
              .mode("always")
              .absolute()
              .top(0)
              .bottom(0)
              .right(0)
              .w(6)
          )
      );
  }

  /**
   * The model & effort control: the effort slider for the current (or staged)
   * model, or the searchable model list it opens. `maxH` keeps the floating
   * menu inside the room left above the composer.
   */
  renderModelMenu(t, cx, maxH = 420) {
    if (this.unifiedPickerEnabled()) {
      return this.modelListOpen
        ? this.renderUnifiedModelList(t, cx, maxH)
        : this.renderUnifiedEffortControl(t, cx);
    }
    return this.modelListOpen ? this.renderModelList(t, cx, maxH) : this.renderEffortControl(t, cx);
  }

  /** The provider line shown under the model name in the control. */
  modelProviderLabel(ctx) {
    if (this.demo) {
      const seam = this.blocks.findLast((block) => block.type === "seam");
      return getHarness(seam?.toHarness)?.label || "Claude Code";
    }
    if (ctx.isOpenCode) {
      const model = this.currentOpenCodeModel();
      const id = this.pendingModel?.provider || (model ? this.providers[model.providerID] || model.providerID : null);
      return id || "OpenCode";
    }
    if (ctx.isClaude) return "Claude Code";
    if (ctx.isCodex) return "Codex";
    if (ctx.isAntigravity) return "Antigravity";
    if (ctx.isCopilot) return "Copilot";
    return ctx.agentName;
  }

  /**
   * The compact view: the model header and a discrete effort slider. The
   * slider only commits on release, so dragging previews without switching.
   */
  renderEffortControl(t, cx) {
    const ctx = this.modelPickerContext();
    const pending = this.pendingModel;
    const info = this.currentModelInfo();
    const modelLabel = pending?.label || info.model || "Model";
    const providerLabel = this.modelProviderLabel(ctx);
    const { options } = this.effortChoices(ctx);
    const value = Number(this.effortSlider?.value()) || 0;
    const index = options.length ? effortIndexFromSlider(value, options.length) : -1;
    const active = options[index] || null;
    const hasEfforts = options.length > 0;

    const slider = hasEfforts
      ? Slider.new(this.effortSlider)
          .axis("horizontal")
          .w_full()
          .px(2)
          .child(
            SliderTrack.new(this.effortSlider)
              .flex()
              .items_center()
              .w_full()
              .h(28)
              .child(
                SliderIndicator.new(this.effortSlider)
                  .relative()
                  .w_full()
                  .h(8)
                  .rounded(4)
                  .bg(withAlpha(t.dim, "35"))
                  .range_style((fill) => fill.rounded(4).bg(t.accent))
                  .child(
                    SliderThumb.new(this.effortSlider)
                      .id("model-effort-thumb")
                      .start(false)
                      .size(20)
                      .rounded(10)
                      // Center the handle on its value: the shell places its
                      // left edge at the position otherwise.
                      .ml(-10)
                      // And center it on the groove: the indicator is 8px
                      // tall, the handle 20px, and it lays out from the top.
                      .mt(-6)
                      .bg(t.accent)
                      .border_2()
                      .border_color(t.raised)
                      .child(
                        // A SliderThumb drops on_click / on_mouse_down: only plain
                        // elements get input listeners. A transparent child
                        // catches the click, while mouse-down still bubbles to
                        // the thumb so dragging stays native.
                        div()
                          .size_full()
                          .on_mouse_down("left", () => {
                            this._effortMoved = false;
                          })
                          .on_click((_e, cx) => this.clickEffortThumb(index, cx))
                      )
                  )
              )
          )
      : null;

    return v_flex()
      .id("model-menu")
      .w(340)
      .max_w("100%")
      .rounded(16)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down_out((_e, cx) => this.dismissModelMenu(cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .p(8)
      .child(
        h_flex()
          .id("model-menu-model-row")
          .w_full()
          .items_center()
          .gap(8)
          .px(8)
          .py(7)
          .rounded(9)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openModelList(cx))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(modelLabel))
              .when(Boolean(providerLabel), (el) =>
                el.child(div().truncate().text_size(10.5).text_color(t.dim).child(providerLabel))
              )
          )
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Change"))
          .child(svg("mods/agent-chat/icons/chevron-right.svg").size(10).flex_none().text_color(t.dim))
      )
      .when(Boolean(pending), (el) =>
        el.child(
          h_flex()
            .mx(6)
            .mb(4)
            .px(8)
            .py(5)
            .rounded(7)
            .bg(withAlpha(t.accent, "14"))
            .items_center()
            .gap(6)
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(10.5)
                .text_color(t.accent)
                .child(`Switches to ${pending.label} when you release`)
            )
            .child(
              div()
                .id("model-pending-apply")
                .flex_none()
                .cursor_pointer()
                .text_size(10.5)
                .font_medium()
                .text_color(t.accent)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => this.applyPendingModel(active || { id: null }, cx))
                .child("Apply")
            )
            .child(
              div()
                .id("model-pending-cancel")
                .flex_none()
                .cursor_pointer()
                .text_size(10.5)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.pendingModel = null;
                  this.syncEffortSlider();
                  cx.notify();
                })
                .child("Cancel")
            )
        )
      )
      .child(
        v_flex()
          .w_full()
          .px(8)
          .pt(4)
          .pb(4)
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .child(
                div().text_size(10.5).font_semibold().text_color(t.dim).child("REASONING EFFORT")
              )
              .when(Boolean(active), (el) =>
                el.child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(renderEffortGlyph(active.id, t, true))
                    .child(div().text_size(11.5).font_medium().text_color(t.accent).child(active.label))
                )
              )
          )
          .when(Boolean(slider), (el) => el.child(slider))
          .when(hasEfforts, (el) =>
            el.child(
              div()
                .relative()
                .w_full()
                .h(14)
                .children(
                  options.map((option, i) => {
                    const pct = sliderValueForEffort(i, options.length);
                    const label = div()
                      .id(`effort-stop-${option.id}`)
                      .absolute()
                      .top(0)
                      .cursor_pointer()
                      .text_size(9.5)
                      .text_color(i === index ? t.accent : t.dim)
                      .when(i === index, (x) => x.font_medium())
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx) => this.commitEffortIndex(i, cx))
                      .child(option.label);
                    // Each label sits under its stop, centered except at the
                    // ends, where centering would push it past the track.
                    if (i === 0) return label.left(0).text_left();
                    if (i === options.length - 1) return label.right(0).text_right();
                    return label.left(`${pct}%`).ml(-30).w(60).text_center();
                  })
                )
            )
          )
          .when(!hasEfforts, (el) =>
            el.child(
              div()
                .py(4)
                .text_size(11.5)
                .text_color(t.dim)
                .child(
                  this.modelsLoading
                    ? "Loading model details…"
                    : ctx.isCodex && !ctx.codexInline
                    ? "Choose an effort in Codex’s native picker."
                    : "This model has no effort levels."
                )
            )
          )
          .when(hasEfforts, (el) =>
            el.child(
              div()
                .text_size(10)
                .text_color(t.dim)
                .child(
                  this._effortDragging
                    ? "Release to apply"
                    : pending
                    ? "Pick an effort, then release to apply both"
                    : "The effort applies when you release"
                )
            )
          )
      );
  }

  /**
   * The searchable model list, grouped by provider where the catalogue has
   * one. Picking a model stages it and returns to the effort slider, except
   * for models with no effort levels, which apply at once.
   */
  renderModelList(t, cx, maxH) {
    const ctx = this.modelPickerContext();
    const row = (id, title, note, selected, onClick) =>
      h_flex()
        .id(id)
        .items_center()
        .gap(10)
        .px(10)
        .py(6)
        .rounded(8)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(
              div()
                .truncate()
                .text_size(12.5)
                .font_medium()
                .text_color(selected ? t.accent : t.foreground)
                .child(title)
            )
            .when(Boolean(note), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(note)))
        )
        .when(selected, (el) => el.child(svg("mods/agent-chat/icons/check.svg").size(13).text_color(t.accent)));

    /** @type {any[]} */
    let modelRows = [];
    if (ctx.isClaude && this.claudeModels.length > 0) {
      const filtered = this.claudeModels.filter((m) =>
        matchesModelQuery(ctx.searchQuery, [m.label, m.id, m.note])
      );
      modelRows = filtered.map((m) =>
        row(
          `model-${m.id}`,
          m.label,
          m.note,
          m.id !== "default" && Boolean(ctx.currentClaudeModel && ctx.currentClaudeModel.id === m.id),
          (_e, cx) =>
            this.pickModel(
              { app: "claude-code", id: m.id, label: m.label, provider: "Claude Code", entry: m },
              cx
            )
        )
      );
      if (!ctx.searchQuery) {
        modelRows.push(
          row("model-open-native", "More models…", "Open Claude Code's /model picker", false, (_e, cx) =>
            this.chooseModel("/model", cx)
          )
        );
      }
    } else if (ctx.isClaude) {
      modelRows = [
        row(
          "model-open-native",
          "Open Claude /model selector",
          this.modelsLoading ? "Discovering models from Claude CLI…" : "Run /model in terminal",
          false,
          (_e, cx) => this.chooseModel("/model", cx)
        ),
      ];
    } else if (ctx.isOpenCode && this.models.length > 0) {
      const groups = new Map();
      for (const m of this.models) {
        if (!groups.has(m.providerID)) groups.set(m.providerID, []);
        groups.get(m.providerID).push(m);
      }
      const providerName = (id) => this.providers[id] || id;
      const ocCurrent = this.currentOpenCodeModel();
      const currentProvider = ocCurrent?.providerID;
      const order = [...groups.keys()].sort((a, b) => {
        if (a === currentProvider) return -1;
        if (b === currentProvider) return 1;
        return providerName(a).localeCompare(providerName(b));
      });
      for (const provider of order) {
        const pName = providerName(provider);
        const entries = groups
          .get(provider)
          .filter((m) => matchesModelQuery(ctx.searchQuery, [m.name, m.modelID, pName, provider]))
          .slice()
          .sort((a, b) => (a.name || a.modelID).localeCompare(b.name || b.modelID));
        if (entries.length === 0) continue;
        modelRows.push(
          div().px(10).pt(6).pb(2).text_size(10.5).font_semibold().text_color(t.dim).child(pName)
        );
        for (const m of entries) {
          const isCurrent = ocCurrent
            ? ocCurrent.providerID === m.providerID && ocCurrent.modelID === m.modelID
            : Boolean(ctx.currentModelName && (ctx.currentModelName === m.name || ctx.currentModelName === m.modelID));
          const label = m.name || prettyModel(m.modelID) || m.modelID;
          modelRows.push(
            row(`model-${provider}-${m.modelID}`, label, "", isCurrent, (_e, cx) =>
              this.pickModel({ app: "opencode", id: m.modelID, label, provider: pName, entry: m }, cx)
            )
          );
        }
      }
    } else if (ctx.codexInline && this.codexModels.length > 0) {
      modelRows = this.codexModels
        .filter((m) => matchesModelQuery(ctx.searchQuery, [m.display_name, m.slug, m.description]))
        .map((m) =>
          row(
            `model-${m.slug}`,
            m.display_name || m.slug,
            m.description || "",
            m.slug === ctx.currentCodexModel?.slug,
            (_e, cx) =>
              this.pickModel(
                { app: "codex", id: m.slug, label: m.display_name || m.slug, provider: "Codex", entry: m },
                cx
              )
          )
        );
    } else if (ctx.isCodex) {
      modelRows = [
        row(
          "model-open-native",
          "Open Codex /model selector",
          this.modelsLoading ? "Discovering models from Codex…" : "Run /model in terminal",
          false,
          (_e, cx) => this.chooseModel("/model", cx)
        ),
      ];
    } else if (ctx.isAntigravity && ctx.agyFamilies.length > 0) {
      modelRows = ctx.agyFamilies
        .filter((fam) => matchesModelQuery(ctx.searchQuery, [fam.label, fam.id, ...Object.values(fam.variants)]))
        .map((fam) =>
          row(
            `model-${fam.id}`,
            fam.label,
            "",
            Boolean(ctx.currentAgyFamily && ctx.currentAgyFamily.id === fam.id),
            (_e, cx) =>
              this.pickModel(
                { app: "antigravity", id: fam.id, label: fam.label, provider: "Antigravity", family: fam },
                cx
              )
          )
        );
    } else if (ctx.isAntigravity) {
      modelRows = [
        row(
          "model-open-native",
          "Open Antigravity /model selector",
          this.modelsLoading ? "Discovering models from agy…" : "Run /model in terminal",
          false,
          (_e, cx) => this.chooseModel("/model", cx)
        ),
      ];
    } else if (ctx.isCopilot && this.copilotModels.length > 0) {
      const current = copilotModelId(ctx.currentModelName);
      modelRows = this.copilotModels
        .filter((m) => matchesModelQuery(ctx.searchQuery, [m.label, m.id, m.description]))
        .map((m) => {
          const selected =
            m.id === current ||
            m.label === ctx.currentModelName ||
            (m.id === "auto" && current === "copilot-fusion");
          return row(`model-${m.id}`, m.label, m.description, selected, (_e, cx) =>
            this.pickModel({ app: "copilot", id: m.id, label: m.label, provider: "Copilot", entry: m }, cx)
          );
        });
    } else if (ctx.isCopilot) {
      modelRows = [
        row(
          "model-open-native",
          "Open Copilot /model selector",
          this.modelsLoading ? "Discovering models from Copilot…" : `Run /model in ${ctx.agentName}`,
          false,
          (_e, cx) => this.chooseModel("/model", cx)
        ),
      ];
    } else {
      modelRows = [
        row("model-open-native", "Open native model selector", `Run /models in ${ctx.agentName}`, false, (_e, cx) =>
          this.chooseModel("/models", cx)
        ),
      ];
    }

    if (ctx.searchQuery && modelRows.length === 0) {
      modelRows = [
        div()
          .px(10)
          .py(12)
          .text_size(12)
          .text_color(t.dim)
          .child(`No models match "${ctx.searchQuery}".`),
      ];
    }

    return v_flex()
      .id("model-menu")
      .w(340)
      .max_w("100%")
      .max_h(maxH)
      .rounded(16)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .on_mouse_down_out((_e, cx) => this.dismissModelMenu(cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(8)
          .px(12)
          .py(9)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("model-menu-back")
              .flex_none()
              .items_center()
              .gap(4)
              .px(6)
              .py(3)
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.backToEffort(cx))
              .child(div().text_size(13).text_color(t.dim).child("‹"))
              .child(div().text_size(11.5).text_color(t.dim).child("Effort"))
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(t.dim)
              .child(ctx.currentModelName || "Models")
          )
      )
      .when(ctx.showSearch, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .items_center()
            .gap(6)
            .mx(8)
            .mt(8)
            .px(8)
            .h(28)
            .rounded(8)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .child(svg("mods/agent-chat/icons/search.svg").size(12).flex_none().text_color(t.dim))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .child(Input.new(this.modelSearch).w_full().text_size(12).text_color(t.foreground))
            )
            .when(Boolean(ctx.searchQuery), (bar) =>
              bar.child(
                div()
                  .id("model-search-clear")
                  .cursor_pointer()
                  .px(4)
                  .text_size(13)
                  .text_color(t.dim)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.modelSearch.set_value("");
                    cx.notify();
                  })
                  .child("×")
              )
            )
        )
      )
      .child(
        v_flex()
          .relative()
          .h(Math.min(320, Math.max(140, maxH - 86)))
          .child(
            v_flex()
              .id("model-menu-models-list")
              .size_full()
              .overflow_y_scroll()
              .p(8)
              .children(modelRows)
          )
          // Always visible: the list is taller than its box, and a bar that
          // only appears while scrolling leaves no sign that there is more.
          .child(
            Scrollbar.vertical("model-menu-models-list")
              .mode("always")
              .absolute()
              .top(0)
              .bottom(0)
              .right(0)
              .w(6)
          )
      );
  }

  /**
   * The agent picker / model menu floating above the composer. It is an
   * absolute child of the chat column, so opening it never reserves space or
   * moves the feed: the drawer covers the bottom of the conversation instead.
   */
  renderDrawerOverlay(t, cx) {
    if (!this.pickerOpen && !this.modelMenuOpen && !this.sessionMenuOpen) return null;
    const monoFont = settings().font_family ?? "JetBrains Mono";
    // Leave a margin of the feed visible; the menu scrolls its own list.
    const maxH = Math.max(
      180,
      Math.min(420, (this._feedHeight > 0 ? this._feedHeight : 420) - 12)
    );
    const composerTop = (this._composerHeight > 0 ? this._composerHeight : 96) + 8;

    if (this.sessionMenuOpen) {
      const menu = this.renderSessionMenu(t);
      if (!menu) return null;
      return h_flex()
        .id("chat-drawer-overlay")
        .absolute()
        .left(0)
        .right(0)
        .bottom(composerTop)
        .px(16)
        .justify_center()
        .child(
          h_flex()
            .w_full()
            .max_w(COLUMN)
            .justify_start()
            .child(
              div()
                .rounded(12)
                .border_1()
                .border_color(t.border)
                .overflow_hidden()
                .child(menu)
            )
        );
    }

    if (!this.pickerOpen && this.modelMenuOpen) {
      // The model control is a compact popover anchored to the model trigger
      // on the right of the composer, not a drawer across the conversation.
      const menu = this.renderModelMenu(t, cx, maxH);
      return h_flex()
        .id("chat-drawer-overlay")
        .absolute()
        .left(0)
        .right(0)
        .bottom(composerTop)
        .px(16)
        .justify_center()
        .child(
          h_flex()
            .w_full()
            .max_w(COLUMN)
            .justify_end()
            .child(menu)
        );
    }

    const picker = this.renderAgentPicker(t, monoFont, cx, maxH);

    return h_flex()
      .id("chat-drawer-overlay")
      .absolute()
      .left(0)
      .right(0)
      .bottom(composerTop)
      .px(16)
      .justify_center()
      .child(
        div()
          .w_full()
          .max_w(COLUMN)
          .rounded(16)
          .border_1()
          .border_color(t.border)
          .overflow_hidden()
          .child(picker)
      );
  }

  /** Banner above the composer for queued switches and boot/blocked status. */
  renderRouterBanner(t, cx) {
    const pending = this.pendingSwitch;
    const boot = this.bootStatus;
    if (!pending && !boot) return null;
    const button = (id, label, primary, onClick) =>
      h_flex()
        .id(id)
        .flex_none()
        .items_center()
        .justify_center()
        .px(10)
        .py(4)
        .rounded(7)
        .cursor_pointer()
        .when(primary, (el) => el.bg(withAlpha(t.accent, "22")).border_1().border_color(withAlpha(t.accent, "80")))
        .when(!primary, (el) => el.bg(t.background).border_1().border_color(t.border))
        .hover((s) => s.bg(t.hover))
        .on_click((event, cx) => {
          cx.stop_propagation?.();
          onClick(event, cx);
        })
        .child(
          div()
            .text_size(11.5)
            .font_medium()
            .text_color(primary ? t.accent : t.foreground)
            .child(label)
        );

    if (pending) {
      const fromLabel = pending.fromLabel || this.selectionHarnessLabel({ harness: this.activeHarness() });
      const toLabel = pending.toLabel || this.selectionHarnessLabel(pending.target);
      const message =
        pending.message ||
        `Waiting for ${fromLabel} to finish before switching to ${toLabel}…`;
      return h_flex()
        .id("router-pending-switch-banner")
        .w_full()
        .max_w(COLUMN)
        .mb(6)
        .px(12)
        .py(8)
        .gap(10)
        .items_center()
        .rounded(12)
        .bg(t.raised)
        .border_1()
        .border_color(withAlpha(t.blocked || t.accent, "70"))
        .child(svg("mods/agent-chat/icons/corner-up-right.svg").size(13).flex_none().text_color(t.blocked || t.accent))
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(message))
        .child(button("router-pending-cancel", "Cancel", false, (_e, cx) => this.cancelPendingSwitch(cx)))
        .child(button("router-pending-stop", "Stop & switch", true, (_e, cx) => this.stopAndSwitchPending(cx)));
    }

    if (boot) {
      const message = boot.message || `Starting ${boot.label || "harness"}…`;
      const address = boot.address || null;
      return h_flex()
        .id("router-boot-banner")
        .w_full()
        .max_w(COLUMN)
        .mb(6)
        .px(12)
        .py(8)
        .gap(10)
        .items_center()
        .rounded(12)
        .bg(t.raised)
        .border_1()
        .border_color(withAlpha(boot.blocked ? t.blocked || t.accent : t.border, boot.blocked ? "80" : "ff"))
        .child(
          svg(boot.blocked ? "mods/agent-chat/icons/shield-alert.svg" : "mods/agent-chat/icons/refresh.svg")
            .size(13)
            .flex_none()
            .text_color(boot.blocked ? t.blocked || t.accent : t.working)
        )
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(message))
        .when(Boolean(address && boot.blocked), (el) =>
          el.child(
            button("router-boot-open", "Open harness", true, () => {
              if (address) run("terminal.peek", { terminal: address });
            })
          )
        );
    }
    return null;
  }

  /**
   * Main composer surface with the model/effort trigger, primary actions, and
   * the bottom workspace context strip.
   */
  renderComposer(t, cx) {
    const rawVal = this.input.value() || "";
    const hasText = !this.screenChoice() && Boolean(rawVal.trim());
    const draftChips = [
      ...this.draftContext.map((entry, index) => ({
        id: `remove-context-${index}`,
        label: typeof entry === "string" ? "Context" : entry.path.split(/[\\/]/).at(-1),
        preview: typeof entry === "string" ? entry.slice(0, 240) : entry.path,
        remove: (cx) => {
          this.draftContext = this.draftContext.filter((_, i) => i !== index);
          cx.notify();
        },
      })),
      ...this.composerAttachments().map((n) => {
        const entry = this.attachments.get(n);
        return {
          id: `remove-attachment-${n}`,
          label: entry.name || `${entry.kind} #${n}`,
          remove: (cx) => this.removeAttachment(n, cx),
        };
      }),
    ];
    const working = this.status === "working";

    const approvalCard = this.renderPendingApprovalActions(t, cx);
    const queued = this.currentQueue().filter(({ id }) => id !== this._activeQueuedMessageId);
    const isQueueMode = this.sendMode === "queue";

    const currentModelInfo = this.pickerTriggerInfo();

    return v_flex()
      .id("chat-composer-area")
      .w_full()
      .flex_none()
      .items_center()
      .px(16)
      .pt(4)
      .pb(12)
      .bg(t.background)
      .on_size_change((size, cx) => this.onComposerResize(size, cx))
      // Pending approvals card docked above composer
      .when(Boolean(approvalCard), (el) => el.child(approvalCard))
      // Persistent queue controls docked above the composer
      .when(queued.length > 0, (el) =>
        el.child(
          v_flex()
            .id("queued-messages-card")
            .w_full()
            .max_w(COLUMN)
            .mb(6)
            .px(12)
            .py(8)
            .gap(4)
            .rounded(12)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .child(
              div()
                .text_size(11)
                .font_semibold()
                .text_color(t.dim)
                .child(`Queued (${queued.length})`)
            )
            .children(
              queued.map((message) => {
                const { id } = message;
                const needsFiles = message.attachments.some((file) => !file.path);
                const preparing = this._preparingQueuedMessages.has(id);
                const status = message.sending ? "Check terminal" :
                  preparing ? "Preparing files…" : needsFiles ? "Reattach files" : null;
                const oneLine = message.text.replace(/\s+/g, " ").trim();
                const preview = oneLine.length > 90 ? `${oneLine.slice(0, 89)}…` : oneLine;
                return h_flex()
                  .id(`queued-msg-${id}`)
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .px(8)
                  .py(4)
                  .rounded(6)
                  .bg(t.background)
                  .child(
                    div()
                      .id(`queued-edit-${id}`)
                      .flex_1()
                      .min_w(0)
                      .rounded(4)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.editQueued(id, cx))
                      .text_size(12)
                      .text_color(t.foreground)
                      .child(preview)
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .items_center()
                      .gap(6)
                      .when(Boolean(status), (el) => el.child(
                        div()
                          .px(6)
                          .text_size(11)
                          .text_color(t.dim)
                          .tooltip(message.sending ? "Check the terminal before editing or resending this message" : "Edit the message to replace any missing attachments")
                          .child(status)
                      ))
                      .when(!message.sending && !needsFiles, (el) => el.child(
                        div()
                          .id(`queued-steer-${id}`)
                          .px(6)
                          .py(2)
                          .rounded(4)
                          .cursor_pointer()
                          .text_size(11)
                          .font_medium()
                          .text_color(t.accent)
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) => this.dispatchQueued(id, cx, { steer: true }))
                          .child(message.failed ? "Retry" : "Steer")
                      ))
                      .child(
                        div()
                          .id(`queued-remove-${id}`)
                          .px(4)
                          .cursor_pointer()
                          .text_size(13)
                          .text_color(t.dim)
                          .hover((s) => s.text_color(t.ansi1 || "#ef4444"))
                          .on_click((_e, cx) => this.removeQueued(id, cx))
                          .child("×")
                      )
                  );
              })
            )
        )
      )
      .when(Boolean(this.pendingSwitch || this.bootStatus), (el) =>
        el.child(this.renderRouterBanner(t, cx))
      )
      // Composer surface card
      .child(
        v_flex()
          .id("chat-composer")
          .w_full()
          .max_w(COLUMN)
          .px(16)
          .pt(10)
          .pb(10)
          .gap(8)
          .rounded(16)
          .bg(t.raised)
          .border_1()
          .border_color(
            this.status === "blocked"
              ? t.blocked
              : this.inputFocused
              ? withAlpha(t.foreground, "40")
              : t.border
          )
          // References and attachments stay above the editable message.
          .when(draftChips.length > 0, (el) =>
            el.child(
              h_flex()
                .flex_wrap()
                .gap(6)
                .children(
                  draftChips.map(({ id, label, preview, remove }) =>
                    h_flex()
                      .items_center()
                      .gap(6)
                      .max_w_full()
                      .px(8)
                      .py(4)
                      .rounded(6)
                      .bg(t.background)
                      .border_1()
                      .border_color(t.border)
                      .tooltip(preview ?? label)
                      .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
                      .child(
                        div()
                          .id(id)
                          .flex_none()
                          .cursor_pointer()
                          .text_size(14)
                          .text_color(t.dim)
                          .tooltip(`Remove ${label}`)
                          .hover((s) => s.text_color(t.ansi1 || "#ef4444"))
                          .on_click((_e, cx) => remove(cx))
                          .child("×")
                      )
                  )
                )
            )
          )
          // Input textarea
          .child(
            Textarea.new(this.input)
              .w_full()
              .min_h(28)
              .text_size(14)
              .text_color(t.foreground)
          )
          // Composer footer controls bar
          .child(
            h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .pt(4)
              // Left: Session menu (...), Attach & Queue/Steer toggle
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .gap(8)
                  .when(!this.demo && Boolean(findAgent(this.terminal)), (el) =>
                    el.child(
                      h_flex()
                        .id("composer-session-menu")
                        .items_center()
                        .justify_center()
                        .px(8)
                        .py(4)
                        .rounded(6)
                        .cursor_pointer()
                        .when(this.sessionMenuOpen, (el) => el.bg(t.hover))
                        .hover((s) => s.bg(t.hover))
                        .tooltip("Session actions")
                        .on_click((_e, cx) => {
                          this.sessionMenuOpen = !this.sessionMenuOpen;
                          if (this.sessionMenuOpen) {
                            this.pickerOpen = false;
                            this.closeModelMenu();
                          }
                          cx.notify();
                        })
                        .child(svg("mods/agent-chat/icons/plus.svg").size(14).text_color(t.dim))
                    )
                  )
                  .child(
                    h_flex()
                      .id("composer-attach")
                      .items_center()
                      .gap(4)
                      .px(8)
                      .py(4)
                      .rounded(6)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.chooseAttachments(cx))
                      .child(svg("mods/agent-chat/icons/paperclip.svg").size(14).text_color(t.dim))
                      .child(div().text_size(12).font_medium().text_color(t.dim).child("Attach"))
                  )
                  .child(
                    h_flex()
                      .id("composer-send-mode")
                      .items_center()
                      .gap(4)
                      .px(8)
                      .py(4)
                      .rounded(6)
                      .cursor_pointer()
                      .when(isQueueMode, (el) => el.bg(withAlpha(t.accent, "18")))
                      .hover((s) => s.bg(isQueueMode ? withAlpha(t.accent, "26") : t.hover))
                      .on_click((_e, cx) => this.toggleSendMode(cx))
                      .child(
                        svg(
                          isQueueMode
                            ? "mods/agent-chat/icons/arrow-up.svg"
                            : "mods/agent-chat/icons/corner-up-right.svg"
                        )
                          .size(13)
                          .text_color(isQueueMode ? t.accent : t.dim)
                      )
                      .child(
                        div()
                          .text_size(12)
                          .font_medium()
                          .text_color(isQueueMode ? t.accent : t.dim)
                          .child(isQueueMode ? "Queue" : "Steer")
                      )
                  )
              )
              // Right: Model + Effort trigger & Primary Action button
              .child(
                h_flex()
                  .min_w(0)
                  .items_center()
                  .gap(8)
                  // Model + Effort Trigger
                  .child(
                    h_flex()
                      .id("model-picker-trigger")
                      .min_w(0)
                      .items_center()
                      .gap(6)
                      .px(10)
                      .h(28)
                      .rounded(8)
                      .cursor_pointer()
                      .when(this.modelMenuOpen, (el) => el.bg(t.hover))
                      .hover((s) => s.bg(t.hover))
                      .tooltip(
                        currentModelInfo.harnessLabel
                          ? `${currentModelInfo.harnessLabel} · ${currentModelInfo.model || "Model"}`
                          : "Model"
                      )
                      .on_click((_e, cx) => {
                        if (this.consumeMenuDismissal()) return;
                        if (this.modelMenuOpen) this.closeModelMenu();
                        else this.openModelMenu(cx);
                        cx.notify();
                      })
                      .child(
                        div()
                          .min_w(0)
                          .truncate()
                          .text_size(12)
                          .font_medium()
                          .text_color(t.foreground)
                          .child(currentModelInfo.model || "Model")
                      )
                      .when(Boolean(currentModelInfo.effort), (el) =>
                        el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(currentModelInfo.effort))
                      )
                      .child(renderEffortGlyph(currentModelInfo.effort, t, true))
                      .child(svg("mods/agent-chat/icons/chevron-down.svg").size(11).flex_none().text_color(t.dim))
                  )
                  // Primary Action Button (Stop / Queue / Steer / Send)
                  .child(
                    div()
                      .id(
                        working && !hasText
                          ? "chat-stop"
                          : working && hasText
                          ? isQueueMode
                            ? "chat-queue"
                            : "chat-steer"
                          : "chat-send"
                      )
                      .size(32)
                      .flex_none()
                      .flex()
                      .items_center()
                      .justify_center()
                      .rounded_full()
                      .bg(
                        working && !hasText
                          ? (t.ansi1 || "#ef4444")
                          : working && hasText
                          ? t.accent
                          : hasText
                          ? t.accent
                          : t.hover
                      )
                      .opacity(working || hasText ? 1.0 : 0.38)
                      .cursor_pointer()
                      .hover((s) => s.opacity(0.85))
                      .on_click((_e, cx) => {
                        if (working && !hasText) {
                          this.stop(cx);
                        } else {
                          this.send(cx);
                        }
                      })
                      .child(
                        working && !hasText
                          ? svg("mods/agent-chat/icons/stop.svg").size(14).text_color("#ffffff")
                          : working && hasText
                          ? svg(
                              isQueueMode
                                ? "mods/agent-chat/icons/arrow-up.svg"
                                : "mods/agent-chat/icons/corner-up-right.svg"
                            )
                              .size(14)
                              .text_color("#ffffff")
                          : svg("mods/agent-chat/icons/send.svg")
                              .size(14)
                              .text_color(hasText ? "#ffffff" : t.foreground)
                      )
                  )
              )
          )
      )
      // Bottom context strip
      .child(
        h_flex()
          .id("composer-context-strip")
          .w_full()
          .max_w(COLUMN)
          .pt(6)
          .px(6)
          .gap(8)
          .items_center()
          .justify_between()
          // Left: Agent switcher, Folder & Git Branch
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .items_center()
              .gap(10)
              .child(
                h_flex()
                  .id("agent-picker-trigger")
                  .flex_none()
                  .items_center()
                  .gap(4)
                  .px(6)
                  .py(2)
                  .rounded(6)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.pickerOpen = !this.pickerOpen;
                    this.sessionMenuOpen = false;
                    this.closeModelMenu();
                    cx.notify();
                  })
                  .child(svg("mods/agent-chat/icons/terminal.svg").size(11.5).flex_none().text_color(t.dim))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.foreground)
                      .child(
                        this.demo
                          ? "Preview"
                          : this.followFocused
                            ? "Auto"
                            : this.terminal || this.stagedSelection?.harnessLabel || "Agent"
                      )
                  )
                  .child(svg("mods/agent-chat/icons/chevron-down.svg").size(10).flex_none().text_color(t.dim))
              )
              .child(
                h_flex()
                  .min_w(0)
                  .items_center()
                  .gap(4)
                  .child(svg("mods/agent-chat/icons/folder.svg").size(12).flex_none().text_color(t.dim))
                  .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.workspaceName()))
              )
              .when(Boolean(this.gitBranch), (el) =>
                el.child(
                  h_flex()
                    .min_w(0)
                    .items_center()
                    .gap(4)
                    .child(svg("mods/agent-chat/icons/git-branch.svg").size(12).flex_none().text_color(t.dim))
                    .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.gitBranch))
                )
              )
          )
          // Right: Notice or keyboard hint
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(this.notice ? t.accent : t.dim)
              .child(this.notice || "Enter to send · Shift+Enter newline · Right-click a message for actions")
          )
      );
  }

  /**
   * Builds every branch once so `herdr-app check` (which has no terminal)
   * validates the whole surface, including rows the feed only builds on
   * screen.
   */
  renderVerificationSample(t, monoFont, cx) {
    const samples = assignKeys([
      { type: "user", text: "test prompt" },
      { type: "user", text: "test provisional prompt", provisional: "Sending…" },
      {
        type: "user",
        text: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12",
      },
      {
        type: "seam",
        id: "seam-test",
        fromHarness: "claude-code",
        fromModel: "Claude Opus 5.5",
        toHarness: "codex",
        toModel: "Codex GPT-5.4",
        fromTerminal: "t1",
        handoffPath: "/tmp/herdr-handoff.test/handoff.md",
        digestPreview: "Test handoff digest",
      },
      { type: "thought", text: "**Analyzing code** to find references.", duration: "1s", summary: "test" },
      { type: "thought", text: "Streaming live thought sentence without heading.", status: "running" },
      { type: "tool", title: "read file", detail: "read content", status: "done", action: "read" },
      { type: "tool", title: "edit file", detail: "diff", status: "done", action: "edit", changedFiles: ["main.js"] },
      { type: "tool", title: "run tests", detail: "exit 0", status: "done", action: "command" },
      { type: "tool", title: "grep search", detail: "match", status: "done", action: "code-search" },
      { type: "tool", title: "web search", detail: "results", status: "done", action: "search" },
      { type: "tool", title: "failed command", detail: "exit 1", status: "error", hasFailure: true, action: "command" },
      { type: "tool", title: "running tool", status: "running", action: "other" },
      {
        type: "tool_group",
        count: 2,
        tools: [
          { title: "t1", detail: "d1", status: "done", action: "edit", changedFiles: ["foo.js"] },
          { title: "t2", status: "error", hasFailure: true, action: "command" },
        ],
        summary: "Changed 1 file and ran 1 command",
        summaryKind: "mixed",
        hasFailure: true,
        changedFiles: ["foo.js"],
        status: "running",
      },
      {
        type: "assistant",
        text: "test **markdown**\n\n| a | b |\n|---|---|\n| 1 | 2 |",
        changedFiles: ["foo.js", "main.js"],
      },
    ]);
    const saved = {
      terminal: this.terminal,
      demo: this.demo,
      agnostic: this.agnostic,
      catalog: this.catalog,
      catalogLoading: this.catalogLoading,
      stagedSelection: this.stagedSelection,
      pendingSwitch: this.pendingSwitch,
      bootStatus: this.bootStatus,
      handoffView: this.handoffView,
      activeBlocks: this.activeBlocks,
      pickerOpen: this.pickerOpen,
      modelMenuOpen: this.modelMenuOpen,
      modelListOpen: this.modelListOpen,
      pendingModel: this.pendingModel,
      known: this.known,
      status: this.status,
      rawText: this.rawText,
      blocks: this.blocks,
      activeDetail: this.activeDetail,
      pinned: this.pinned,
      readingBlocks: this.readingBlocks,
      readingStart: this.readingStart,
      windowStart: this.windowStart,
      hasPending: this.hasPending,
      scrollY: this.scrollY,
      scrollFromBottom: this.scrollFromBottom,
      _contentHeight: this._contentHeight,
      _pendingPrepend: this._pendingPrepend,
      _drawnStatus: this._drawnStatus,
      gitBranch: this.gitBranch,
    };
    const savedSlider = this.effortSlider?.value() ?? 0;
    const out = [];
    this.pickerOpen = true;
    this.modelMenuOpen = true;
    this.gitBranch = "main";
    if (!this.known || this.known.length === 0) {
      this.known = [{ key: "test-agent", name: "Test Agent", run: ["test"] }];
    }
    this.status = "blocked";
    this.rawText = "Sample raw terminal output\nLine 2";
    this.setBlocks(samples);
    this.windowStart = 0;
    this.readingBlocks = null;
    this.pinned = false;

    out.push(
      this.renderAgentPicker(t, monoFont, cx),
      this.renderPendingApprovalActions(t, cx),
      this.renderComposer(t, cx)
    );
    // The model control has two views: the searchable list and the effort
    // slider (exercised with a staged model so the slider branch is built).
    this.modelListOpen = true;
    out.push(this.renderModelMenu(t, cx));
    this.modelListOpen = false;
    this.pendingModel = {
      app: "opencode",
      id: "test",
      label: "Test Model",
      provider: "Test",
      entry: { modelID: "test", name: "Test Model", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
    };
    this.effortSlider.set_value(50);
    out.push(this.renderModelMenu(t, cx));
    this.pendingModel = null;
    // Unified picker (both views), router banners, handoff overlay and the
    // View harness button get materialized here too.
    this.demo = null;
    this.catalogLoading = false;
    this.catalog = {
      updatedAt: Date.now(),
      installed: ["claude-code", "codex"],
      byHarness: {},
      entries: [
        {
          key: "claude-code::opus",
          harness: "claude-code",
          harnessLabel: "Claude Code",
          id: "opus",
          label: "Claude Opus 5.5",
          providerID: null,
          providerName: null,
          efforts: ["low", "medium", "high"],
          defaultEffort: "high",
        },
        {
          key: "codex::gpt-5.4",
          harness: "codex",
          harnessLabel: "Codex",
          id: "gpt-5.4",
          label: "Codex GPT-5.4",
          providerID: null,
          providerName: null,
          efforts: ["medium", "high"],
          defaultEffort: "high",
        },
      ],
    };
    this.stagedSelection = {
      harness: "claude-code",
      modelId: "opus",
      modelLabel: "Claude Opus 5.5",
      providerID: null,
      providerName: null,
      harnessLabel: "Claude Code",
      effort: "high",
    };
    this.effortSlider.set_value(50);
    this.recentSelections = [
      { harness: "codex", modelId: "gpt-5.4", providerID: null, effort: "high", usedAt: 2 },
      { harness: "claude-code", modelId: "opus", providerID: null, effort: "medium", usedAt: 1 },
    ];
    out.push(this.renderUnifiedEffortControl(t, cx));
    out.push(this.renderUnifiedModelList(t, cx, 420));
    this.pendingSwitch = {
      target: { harness: "codex", modelId: "gpt-5.4", modelLabel: "Codex GPT-5.4", effort: "high" },
      prompt: "queued prompt",
      draft: "queued prompt",
      contextSuffix: "",
      fromLabel: "Claude Code",
      toLabel: "Codex",
    };
    out.push(this.renderRouterBanner(t, cx));
    this.pendingSwitch = null;
    this.bootStatus = {
      phase: "blocked",
      message: "Waiting for Codex…",
      label: "Codex",
      address: "t2",
      blocked: true,
    };
    out.push(this.renderRouterBanner(t, cx));
    this.bootStatus = { phase: "starting", message: "Starting Codex…", label: "Codex", blocked: false };
    out.push(this.renderRouterBanner(t, cx));
    this.bootStatus = null;
    const seamSample = samples.find((block) => block.type === "seam");
    this.handoffView = seamSample;
    out.push(this.renderHandoffView(t, cx));
    this.handoffView = null;
    this.terminal = "t1";
    out.push(this.renderDrawerOverlay(t, cx));
    this.pickerOpen = false;
    out.push(this.renderDrawerOverlay(t, cx));
    this.pickerOpen = true;
    out.push(this.renderFeed(t, monoFont, cx), this.renderEmptyFeed(t));

    this.status = "working";
    out.push(this.renderComposer(t, cx));
    out.push(this.renderWorkingBar(t));
    out.push(...this.feedRows().map((b) => this.renderRow(b, t, monoFont)));
    for (const b of samples) this.expanded.add(b.ekey);
    this.copiedKey = samples[0].ekey;
    out.push(...samples.map((b) => this.renderRow(b, t, monoFont)));
    this.contextMenu = {
      owner: `row-${samples[0].key}`,
      key: samples[0].key,
      ekey: samples[0].ekey,
      text: this.blockContextText(samples[0]),
      x: 10,
      y: 10,
    };
    out.push(this.renderContextMenu(t, cx));
    this.contextMenu = null;
    for (const b of samples) this.expanded.delete(b.ekey);
    this.copiedKey = null;

    Object.assign(this, saved);
    this.effortSlider?.set_value(savedSlider);
    return v_flex().children(out.filter(Boolean));
  }

  /**
   * Marks the connected terminal as read in Herdr when it is in "done" state,
   * then restores focus to the chat pane. Feed clicks invoke this only when
   * both panes are known, so focusing a terminal cannot strand the user there.
   * @param {any} cx
   */
  /** Maps a locally acknowledged `done` turn to `idle` until the agent leaves `done`. */
  normalizeReadStatus(status) {
    if (status === "done" && this._doneReadFor === this.terminal) return "idle";
    if (status !== "done" && this._doneReadFor === this.terminal) this._doneReadFor = null;
    return status;
  }

  /**
   * Marks the connected terminal as read when Herdr reports it as `done`.
   * Clears the local/published `done` status immediately (including for
   * background terminals with no pane of their own) and, when the terminal has
   * a pane, briefly focuses it and restores focus to the chat pane.
   * @param {any} cx
   */
  markTerminalRead(cx) {
    const myPane = this._paneId;
    if (!this.terminal || !myPane || this.demo || this._markingRead) return;
    const agent = agents().find((a) => a.address === this.terminal);
    if (agent?.status !== "done" && this.status !== "done") return;

    this._doneReadFor = this.terminal;
    if (this.status === "done") {
      this.status = "idle";
      this.publishActiveTerminal();
      cx.notify();
    }

    if (agent?.status !== "done" || !panes().some((p) => p.terminal === this.terminal)) return;

    this._markingRead = true;
    try {
      run("pane.focus", { terminal: this.terminal });
      run("pane.focus", { pane: myPane });
      cx.timer.after(20, () => {
        this._markingRead = false;
        if (focused()?.pane === myPane && !this.inputFocused) this.handle.focus();
        cx.notify();
      });
    } catch {
      this._markingRead = false;
    }
  }

  /** Auto-renames this tab from the first prompt when it still has a default title. */
  autoRenameTab(prompt) {
    if (this.demo || checking() || this._tabAutoRenamed) return;
    const raw = String(prompt || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (!raw) return;
    const clean = raw.replace(/\s+/g, " ");
    const title = clean.length > 42 ? `${clean.slice(0, 41).trimEnd()}…` : clean;
    this.publishActiveTerminal();
    const myPane = this._paneId ? panes().find((p) => p.pane === this._paneId) : null;
    if (!myPane?.tab) return;
    const tab = spaces().flatMap((s) => s.tabs || []).find((t) => t.id === myPane.tab);
    const currentName = String(tab?.name || "").trim();
    if (currentName && currentName !== "Agent Chat" && !/^tb\d+$/.test(currentName)) {
      this._tabAutoRenamed = true;
      return;
    }
    this._tabAutoRenamed = true;
    try {
      run("tab.rename", { id: myPane.tab, name: title });
    } catch (_e) {}
  }

  /**
   * Binds an unbound standalone chat pane on its first on-screen render and
   * restores its saved terminal/conversation after a mod reload.
   */
  bindVisiblePane(cx) {
    if (this.demo || checking() || this._paneId) return;
    const all = panes();
    const matches = (x) =>
      x.mod === "agent-chat" &&
      !claimedStandalonePanes.has(x.pane) &&
      (this.hostTerminal
        ? all.some((other) => other.tab === x.tab && other.terminal === this.hostTerminal)
        : !all.some((other) => other.tab === x.tab && other.terminal));
    const focusedId = focused()?.pane;
    const focusedChat = focusedId && all.find((x) => x.pane === focusedId && matches(x));
    let bound = focusedChat?.pane || null;
    if (!bound) {
      const activeTab = spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id;
      const tabChat = activeTab && all.find((x) => x.tab === activeTab && matches(x));
      bound = tabChat?.pane || null;
    }
    if (!bound) return;
    this._paneId = bound;
    if (!this.hostTerminal) claimedStandalonePanes.add(bound);
    if (this.agnostic && !this.terminal) {
      let restored = false;
      try {
        const saved = shared("agent-chat.activeTerminals")?.[bound];
        if (saved?.terminal && terminals().some((t) => t.address === saved.terminal)) {
          this.terminal = saved.terminal;
          this.agnostic = false;
          restored = true;
          this.restoreConversation(cx);
          this.update(cx);
        }
      } catch (_e) {}
      if (!restored) {
        const ownerSpace = this.ownerSpace(spaces(), all);
        const explicitPropCwd = String(props()?.folder || props()?.cwd || "").trim();
        const resolvedCwd = explicitPropCwd || this.currentSpaceFolder(ownerSpace, all);
        if (ownerSpace) this.machine = ownerSpace.machine ?? null;
        if (resolvedCwd) this.cwd = resolvedCwd;
        if (this.conversation && (this.conversation.generations?.length || 0) === 0) {
          this.conversation.machine = this.machine ?? null;
          if (resolvedCwd) this.conversation.cwd = resolvedCwd;
        }
      }
    }
  }

  /** Publishes this pane's active harness terminal so pane-plus and reloads can restore it. */
  publishActiveTerminal() {
    if (this.demo || checking()) return;
    const pane = this._paneId;
    if (!pane) return;
    const address = this.terminal && this.terminal !== "demo" ? this.terminal : null;
    if (!address) return;
    const harness = this.activeHarness();
    const label = getHarness(harness)?.label || harness || "harness";
    const conversationId = this.conversation?.id || null;
    // While this chat is on screen its own resolved status (blocked prompts
    // settled against the live screen, quota errors, etc.) is the freshest
    // source for the Agents panel. Hidden chats fall back to the live terminal
    // status there instead of publishing a stale snapshot.
    const status = this.isShown() ? this.status : null;
    const doneRead = this._doneReadFor === address;
    const sig = `${pane}:${address}:${label}:${conversationId || ""}:${status || ""}:${doneRead ? 1 : 0}`;
    if (this._publishedTerminalSig === sig) return;
    this._publishedTerminalSig = sig;
    try {
      const prev = shared("agent-chat.activeTerminals") || {};
      setShared("agent-chat.activeTerminals", {
        ...prev,
        [pane]: { terminal: address, harness, label, conversationId, status, doneRead },
      });
    } catch (_e) {}
  }

  /**
   * Ends the terminals this chat spawned, once its pane is really gone. Herdr
   * also calls this on app quit, where the pane stays and comes back on the next
   * start: the agents then stay too. Whatever is missed here (a crash, a slow
   * close) is left to `collectUnusedTerminals`.
   * @param {any} cx
   */
  async close(cx) {
    openChats.delete(this);
    if (this._paneId) claimedStandalonePanes.delete(this._paneId);
    const owner = this.ownerKey();
    if (this.demo || checking() || !owner) return;
    const deadline = Date.now() + CLOSE_CONFIRM_MS;
    while (ownerAlive(owner, gcWorld())) {
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => cx.timer.after(15, resolve));
    }
    const addresses = terminalsToClose({
      appId: installId(),
      owner,
      conversation: this.conversation,
      world: gcWorld(),
      inUse: new Set([...openChats].map((chat) => chat.terminal).filter(Boolean)),
    });
    // One command, already started: it outlives the time Herdr allows here.
    if (addresses.length > 0) {
      exec("sh", ["-c", 'for t in "$@"; do hc kill "$t"; hc rm "$t"; done', "sh", ...addresses]).catch(() => {});
    }
    try {
      const prev = shared("agent-chat.activeTerminals") || {};
      if (this._paneId in prev) {
        const next = { ...prev };
        delete next[this._paneId];
        setShared("agent-chat.activeTerminals", next);
      }
    } catch (_e) {}
  }

  render(cx) {
    this.bindVisiblePane(cx);
    this.publishActiveTerminal();
    const t = theme();
    const monoFont = settings().font_family ?? "JetBrains Mono";

    if (checking() && !this.demo && !this._verifiedPaths) {
      this._verifiedPaths = true;
      this.renderVerificationSample(t, monoFont, cx);
    }

    if (!this.terminal && !this.agnostic) {
      if (!this._verifiedPaths) {
        this._verifiedPaths = true;
        this.renderVerificationSample(t, monoFont, cx);
      }
      return v_flex()
        .id("agent-chat-empty")
        .track_focus(this.handle)
        .size_full()
        .items_center()
        .justify_center()
        .bg(t.background)
        .gap(10)
        .child(svg("mods/agent-chat/icons/chat.svg").size(32).text_color(t.dim))
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child("No agent connected"))
        .child(div().text_size(13).text_color(t.dim).child("Open or focus an agent terminal to start chatting."))
        .when(this.known.length > 0, (el) =>
          el.child(
            h_flex()
              .gap(8)
              .pt(8)
              .children(
                this.known.map((k) =>
                  h_flex()
                    .id(`empty-known-${k.key}`)
                    .items_center()
                    .gap(6)
                    .px(12)
                    .h(32)
                    .rounded_full()
                    .border_1()
                    .border_color(t.border)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click(() => {
                      const folder = this.currentSpaceFolder();
                      run("terminal.open", { argv: k.run, ...(folder ? { folder } : {}) });
                    })
                    .child(iconFor(k, 14, t.foreground))
                    .child(div().text_size(12.5).text_color(t.foreground).child(k.name))
                )
              )
          )
        );
    }

    return v_flex()
      .id("agent-chat-view")
      .track_focus(this.handle)
      .key_context("AgentChat")
      .on_action("agent-chat.page-up", (_e, cx) => this.pageScroll(1, cx))
      .on_action("agent-chat.page-down", (_e, cx) => this.pageScroll(-1, cx))
      .on_action("agent-chat.scroll-top", (_e, cx) => {
        if (!this.readingBlocks) this.startReading(cx);
        while (this.readingStart > 0) this.loadEarlier(cx);
        const { maxScroll } = this.currentFeedLayout();
        this.scrollY = 0;
        this.scrollFromBottom = maxScroll;
        this.saveScrollState();
        cx.notify();
      })
      .on_action("agent-chat.scroll-bottom", (_e, cx) => this.returnToLive(cx))
      .on_key_down((event, cx) => this.handleKeyDown(event, cx))
      .when(!this.demo, (el) => el
        .on_mouse_up("left", (event, cx) => this.takeExplorerDrop(event, cx))
        .on_drop((event, cx) => {
          cx.stop_propagation();
          this.stageFileReferences(event.paths, null, cx);
        }))
      // Any press outside the menu closes it; the menu stops its own presses,
      // and a right-click on a row opens the next menu before this runs.
      .on_mouse_down("left", (_e, cx) => this.closeContextMenu(cx))
      .on_mouse_down("right", (_e, cx) => this.closeContextMenu(cx))
      .relative()
      .size_full()
      .bg(t.background)
      .child(this.renderFeed(t, monoFont, cx))
      .child(this.renderComposer(t, cx))
      // Floating, in the root so it covers the feed instead of shrinking it.
      .when(this.pickerOpen || this.modelMenuOpen || this.sessionMenuOpen, (el) =>
        el.child(this.renderDrawerOverlay(t, cx))
      );
  }
}
