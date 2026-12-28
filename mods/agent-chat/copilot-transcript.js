// Reads a GitHub Copilot CLI session from its events journal under
// ~/.copilot/session-state/<sessionId>/events.jsonl, so the chat shows the
// real turns instead of a reconstruction of the terminal screen (whose
// startup promo box, notices and input-box borders otherwise leak into the
// feed as prose).
//
// Mapping: terminal → foreground pid (`hc get`) → the session dir holding
// `inuse.<pid>.lock` for that pid's process family (the `copilot` binary is a
// child of the node launcher `hc get` reports). When no lock matches, the
// session is the one whose workspace.yaml names the terminal's cwd and was
// created at/after the terminal. A manual `/new` or `/resume` in the TUI
// moves the lock to the new session dir; locate() rechecks every few seconds
// and follows it.
import { hc, exec, terminals } from "herdr";
import {
  textOf,
  clip,
  toolTitle,
  classifyTool,
  itemsToBlocks,
  terminalMachine,
  stripHarnessXml,
} from "./transcript-blocks.js";
import {
  EARLIER_BATCH_LINES,
  followJsonl,
  readJsonlRange,
} from "./jsonl-tail.js";

/** Copilot tool names whose classifyTool category differs from Copilot's spelling. */
const CLASSIFY_ALIAS = { rg: "grep", web_fetch: "webfetch", web_search: "websearch", search_code_subagent: "task" };

/** The tool autopilot ends a turn with; its summary is shown as the reply. */
const COMPLETE_TOOL = "task_complete";

/**
 * A Copilot model id as its TUI names it: "gpt-5.6-luna" → "GPT-5.6 Luna",
 * "claude-sonnet-4.5" → "Claude Sonnet 4.5", "fusion" → "Fusion".
 * @param {string|null} id
 * @returns {string|null}
 */
export function copilotModelLabel(id) {
  if (!id) return null;
  const parts = String(id).split(/[-_/]/).filter(Boolean);
  if (!parts.length) return null;
  const label = parts
    .map((w) => {
      if (/^(?:gpt|mai)$/i.test(w) || /^o\d/i.test(w)) return w.toUpperCase();
      return /^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1);
    })
    .join(" ");
  return label.replace(/^(Gpt|GPT) (\d)/, "GPT-$2");
}

/**
 * Tool arguments as an object; Copilot normally stores an object, but a
 * JSON string fallback keeps a string payload readable.
 * @param {*} args
 * @returns {object}
 */
function copilotArgs(args) {
  if (!args) return {};
  if (typeof args === "string") {
    // `apply_patch` takes the bare patch envelope, not an object.
    if (args.trimStart().startsWith("*** Begin Patch")) return { patch: args };
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === "object" ? parsed : { description: args };
    } catch (_e) {
      return { description: args };
    }
  }
  return typeof args === "object" ? args : {};
}

/**
 * Finds (or creates) the tool item for a call id in `state`, keeping feed
 * order: the item lands where its call first appears.
 * @param {{items: Array<object>, tools: Map<string, object>}} state
 * @param {string} callId
 * @param {string} name
 * @param {*} rawArgs
 * @param {string} [intention]
 * @returns {object}
 */
function upsertTool(state, callId, name, rawArgs, intention) {
  const input = copilotArgs(rawArgs);
  let item = callId ? state.tools.get(callId) : null;
  if (!item) {
    const classified = classifyTool(CLASSIFY_ALIAS[name] || name, input);
    let title = toolTitle(name, input);
    if (title === name && intention) {
      title = `${name} · ${String(intention).trim()}`.slice(0, 60);
    }
    item = {
      type: "tool",
      name: name || "tool",
      input,
      action: classified.action,
      changedFiles: classified.changedFiles,
      title,
      detail: "",
      status: "running",
      hasFailure: false,
    };
    state.items.push(item);
    if (callId) state.tools.set(callId, item);
  } else {
    if (name) item.name = name;
    item.input = input;
    const classified = classifyTool(CLASSIFY_ALIAS[item.name] || item.name, input, item.title);
    item.action = classified.action;
    item.changedFiles = classified.changedFiles;
    const title = toolTitle(item.name, input);
    if (title !== item.name) item.title = title;
  }
  return item;
}

/**
 * Ingests a single parsed Copilot events.jsonl entry into `state`.
 * @param {{items: Array<object>, tools: Map<string, object>, completeCalls: Set<string>, model: string|null, effort: string|null, sessionId: string|null}} state
 * @param {object} entry
 */
export function ingestCopilotEntry(state, entry) {
  if (!entry || typeof entry !== "object") return;
  // A subagent writes its whole conversation to the parent's journal: its
  // prompt is not the user's and its replies are not this agent's. The
  // parent's own tool call already carries the result.
  if (entry.agentId) return;
  const data = entry.data || {};

  if (entry.type === "session.start") {
    if (data.sessionId) state.sessionId = data.sessionId;
    if (data.selectedModel) state.model = data.selectedModel;
    if (data.reasoningEffort) state.effort = String(data.reasoningEffort).toLowerCase();
    return;
  }

  if (entry.type === "session.model_change") {
    const model = data.newModel;
    if (model && state.model && model !== state.model) {
      state.items.push({ type: "notice", tone: "info", text: `Model set to ${copilotModelLabel(model)}` });
    }
    if (model) state.model = model;
    const effort = data.reasoningEffort ? String(data.reasoningEffort).toLowerCase() : null;
    if (effort && state.effort && effort !== state.effort) {
      state.items.push({ type: "notice", tone: "info", text: `Effort set to ${effort}` });
    }
    if (effort) state.effort = effort;
    return;
  }

  // Autopilot ends a turn with a `task_complete` call instead of a reply, so
  // its summary is the turn's answer.
  if (entry.type === "session.task_complete") {
    const text = String(data.summary || "").trim();
    const last = state.items[state.items.length - 1];
    if (text && !(last?.type === "assistant" && last.text === text)) state.items.push({ type: "assistant", text });
    return;
  }

  if (entry.type === "user.message") {
    // Skill text, memories, notifications and autopilot nudges are also
    // recorded as user messages, with the source that injected them.
    if (data.source && data.source !== "user") return;
    const raw = typeof data.content === "string" ? data.content : textOf(data.content);
    let text = stripHarnessXml(raw) || raw.trim();
    if (!text && Array.isArray(data.attachments) && data.attachments.length) {
      text = data.attachments
        .map((a) => a?.displayName || a?.name || a?.filename)
        .filter(Boolean)
        .join("\n");
    }
    if (text) state.items.push({ type: "user", text });
    return;
  }

  if (entry.type === "assistant.message") {
    if (data.model && !state.model) state.model = data.model;
    const text = String(data.content || "").trim();
    if (text) state.items.push({ type: "assistant", text });
    for (const req of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
      if (req?.name === COMPLETE_TOOL) continue;
      if (req?.toolCallId || req?.name) {
        upsertTool(state, req.toolCallId, req.name || "tool", req.arguments, req.intentionSummary);
      }
    }
    return;
  }

  if (entry.type === "tool.execution_start") {
    if (data.model && !state.model) state.model = data.model;
    if (data.toolName === COMPLETE_TOOL) {
      if (data.toolCallId) state.completeCalls.add(data.toolCallId);
      return;
    }
    upsertTool(state, data.toolCallId, data.toolName || "tool", data.arguments, data.intentionSummary);
    return;
  }

  if (entry.type === "tool.execution_complete") {
    if (state.completeCalls.has(data.toolCallId)) return;
    const fallbackName =
      data.toolName ||
      (typeof data.toolTelemetry?.properties?.command === "string" ? data.toolTelemetry.properties.command : "") ||
      "tool";
    let item = data.toolCallId ? state.tools.get(data.toolCallId) : null;
    if (!item) item = upsertTool(state, data.toolCallId, fallbackName, data.arguments);
    if (data.success === false) {
      item.status = "error";
      item.hasFailure = true;
      item.detail = clip(String(data.error?.message || textOf(data.result?.content) || data.error?.code || "Failed"));
    } else {
      item.status = "done";
      item.hasFailure = false;
      const result = data.result || {};
      item.detail = clip(textOf(result.content) || textOf(result.detailedContent) || textOf(result) || "");
    }
    return;
  }
}

const PY_LOCATE_COPILOT = [
  "import datetime, glob, os, re, subprocess, sys",
  "fg = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 0",
  "cwd = sys.argv[2] if len(sys.argv) > 2 else ''",
  "created_ms = int(float(sys.argv[3])) if len(sys.argv) > 3 and sys.argv[3] else 0",
  "root = os.path.join(os.path.expanduser('~/.copilot'), 'session-state')",
  "family = set()",
  "if fg:",
  "    family.add(fg)",
  "    try:",
  "        pp = {}",
  "        for line in subprocess.check_output(['ps', '-eo', 'pid=,ppid='], text=True).splitlines():",
  "            p = line.split()",
  "            if len(p) == 2:",
  "                try: pp[int(p[0])] = int(p[1])",
  "                except Exception: pass",
  "        if fg in pp: family.add(pp[fg])",
  "        for c, par in pp.items():",
  "            if par == fg: family.add(c)",
  "    except Exception: pass",
  "for lock in sorted(glob.glob(os.path.join(root, '*', 'inuse.*.lock'))):",
  "    m = re.search(r'inuse\\.(\\d+)\\.lock$', lock)",
  "    if m and int(m.group(1)) in family:",
  "        print('lock:' + os.path.dirname(lock)); sys.exit(0)",
  "def field(text, key):",
  "    for line in text.splitlines():",
  "        if line.startswith(key + ':'):",
  "            return line[len(key) + 1:].strip().strip('\"\\'')",
  "    return ''",
  "best = None",
  "for y in glob.glob(os.path.join(root, '*', 'workspace.yaml')):",
  "    try:",
  "        text = open(y, encoding='utf-8', errors='ignore').read()",
  "        if field(text, 'cwd') != cwd and field(text, 'git_root') != cwd: continue",
  "        ts = field(text, 'created_at')",
  "        ms = datetime.datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp() * 1000 if ts else 0",
  "        if created_ms and ms and ms < created_ms - 5000: continue",
  "        if best is None or ms < best[0]: best = (ms, os.path.dirname(y))",
  "    except Exception: pass",
  "if best: print('cwd:' + best[1])",
].join("\n");

export class CopilotTranscript {
  constructor(terminal) {
    this.terminal = terminal;
    this.machine = terminalMachine(terminal);
    this.path = null;
    this.sessionId = null;
    this.lines = 0;
    this.offset = 0;
    this.changed = true;
    this.items = [];
    this.tools = new Map();
    this.completeCalls = new Set();
    this.model = null;
    this.effort = null;
    this.miss = 0;
    this.pid = null;
    this.pidAt = 0;
    this.startLine = 1;
    this.hasEarlier = false;
    this.rawLines = [];
    this.checkedAt = 0;
    this._blocks = null;
    this._working = null;
  }

  /** Display name of the current model id ("gpt-5.6-luna" → "GPT-5.6 Luna"). */
  get modelLabel() {
    return copilotModelLabel(this.model);
  }

  /** Drops the located session; the next locate() re-locks onto the live one. */
  reset() {
    this.path = null;
    this.sessionId = null;
    this.lines = 0;
    this.offset = 0;
    this.changed = true;
    this.startLine = 1;
    this.hasEarlier = false;
    this.rawLines = [];
    this.items = [];
    this.tools = new Map();
    this.completeCalls = new Set();
    this.model = null;
    this.effort = null;
    this.checkedAt = 0;
    this._blocks = null;
    this._working = null;
  }

  /**
   * Follows a `/new` or `/resume` done in the TUI: the inuse lock moves to
   * the new session dir, and the recheck in locate() picks it up.
   * @param {object} _change unused; the lock is re-read either way
   */
  async switchSession(_change) {
    this.reset();
    this.miss = 0;
  }

  async locate() {
    const now = Date.now();
    if (this.path && now - this.checkedAt < 3000) return this.path;
    if (!this.path && now - this.miss < 3000) return null;
    this.checkedAt = now;

    const term = terminals().find((t) => t.address === this.terminal);
    const cwd = term?.cwd || "";
    const createdMs = term?.created_ms || 0;

    if (!this.pid || now - this.pidAt > 3000) {
      this.pidAt = now;
      try {
        const g = await hc(["get", this.terminal, "--json"]);
        if (g.code === 0 && g.stdout) {
          this.pid = JSON.parse(g.stdout)?.foreground?.pid || null;
        }
      } catch (_e) {}
    }

    const res = await exec(
      "python3",
      ["-c", PY_LOCATE_COPILOT, String(this.pid || ""), cwd, String(createdMs || 0)],
      this.machine ? { on: this.machine } : undefined
    );
    const found = res?.code === 0 ? String(res.stdout || "").trim() : "";
    const kind = found.startsWith("lock:") ? "lock" : found.startsWith("cwd:") ? "cwd" : null;
    const dir = kind ? found.slice(kind.length + 1).trim() : "";
    // A cwd guess may only open the feed, never move it to another session:
    // a second Copilot in the same folder must not hijack this pane.
    if (!dir || (kind === "cwd" && this.path)) {
      if (!this.path) this.miss = now;
      return this.path;
    }
    const eventsPath = `${dir}/events.jsonl`;
    if (eventsPath !== this.path) {
      this.reset();
      this.checkedAt = now;
      this.path = eventsPath;
      this.sessionId = dir.split("/").pop() || null;
    }
    this.miss = 0;
    // A fresh session may not have written events.jsonl yet; still located.
    return this.path;
  }

  /**
   * Whether the events file exists yet (a just-started session has none).
   * Herdr's fs/promises subset has no `stat`, so probe with the shell —
   * a caught `fs.stat` TypeError reads as "missing" forever and the
   * journal would never be picked up once Copilot writes it.
   */
  async eventsExist(path) {
    const res = await exec(
      "sh",
      ["-lc", 'test -f "$1"', "_", path],
      this.machine ? { on: this.machine } : undefined
    );
    return res?.code === 0;
  }

  async refresh(agentWorking) {
    const path = await this.locate();
    if (!path) {
      const changed = this._blocks === null || this._blocks.length > 0;
      this._blocks = [];
      return { blocks: this._blocks, changed };
    }
    if (this.lines === 0) {
      if (!(await this.eventsExist(path))) {
        const changed = this._blocks === null || this._blocks.length > 0 || agentWorking !== this._working;
        this._working = agentWorking;
        this._blocks = [];
        return { blocks: this._blocks, changed };
      }
    }
    const lines = await followJsonl(this, path);
    if (!lines) return null;
    for (const line of lines) {
      this.rawLines.push(line);
      if (!line) continue;
      try {
        ingestCopilotEntry(this, JSON.parse(line));
      } catch (_e) {}
    }
    const changed = lines.length > 0 || agentWorking !== this._working;
    this._working = agentWorking;
    if (changed || !this._blocks) this._blocks = this.blocks(agentWorking);
    return { blocks: this._blocks, changed };
  }

  async loadEarlier(batchLines = EARLIER_BATCH_LINES) {
    if (!this.path || !this.hasEarlier || this.startLine <= 1) {
      return { blocks: this._blocks || [], changed: false, hasEarlier: false };
    }
    const from = Math.max(1, this.startLine - batchLines);
    const to = this.startLine - 1;
    const older = await readJsonlRange(this.path, from, to, this.machine);
    this.startLine = from;
    this.hasEarlier = from > 1;
    if (!older.length) {
      return { blocks: this._blocks || [], changed: false, hasEarlier: this.hasEarlier };
    }
    this.rawLines = [...older, ...this.rawLines];
    this.items = [];
    this.tools = new Map();
    this.completeCalls = new Set();
    // Replayed from the start: switch notices compare against earlier values.
    this.model = null;
    this.effort = null;
    for (const line of this.rawLines) {
      if (!line) continue;
      try {
        ingestCopilotEntry(this, JSON.parse(line));
      } catch (_e) {}
    }
    this._blocks = this.blocks(this._working);
    return { blocks: this._blocks, changed: true, hasEarlier: this.hasEarlier };
  }

  blocks(agentWorking) {
    return itemsToBlocks(this.items, agentWorking);
  }
}
