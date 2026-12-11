// Reads an Antigravity CLI session from its JSONL transcript under ~/.gemini/antigravity-cli/brain.
import { hc, exec, home, readTextFile, terminals } from "herdr";
import * as fs from "fs/promises";
import {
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

/**
 * Strips the leading `Created At:` / `Completed At:` timestamps Antigravity prepends to GENERIC tool outputs.
 * @param {string} raw
 * @returns {string}
 */
function stripGenericTimestamps(raw) {
  return String(raw || "")
    .replace(/^(?:Created At|Completed At):[^\n]*\n+/gm, "")
    .trim();
}

/**
 * Parses a tool call's arguments field (object or JSON string) safely.
 * @param {string|object} args
 * @returns {object}
 */
function parseToolArgs(args) {
  if (args && typeof args === "object") return args;
  if (typeof args !== "string" || !args.trim()) return {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_e) {
    return {};
  }
}

/**
 * Splits an Antigravity "Model Selection" value such as "Gemini 4 Neon (Medium)"
 * into its model and effort. A parenthesised suffix that is not an effort level
 * (e.g. "Orchestrator (Neon)") stays part of the model name.
 * @param {string} value
 * @returns {{model: string, effort: string|null}}
 */
function splitSelection(value) {
  const val = String(value || "").trim();
  const eff = val.match(/\s*\((minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i);
  if (!eff) return { model: val, effort: null };
  return { model: val.slice(0, -eff[0].length).trim(), effort: eff[1].toLowerCase() };
}

/**
 * Ingests a single parsed Antigravity transcript JSONL entry into `state`.
 * @param {{ items: Array<object>, tools: Map<string, object>, lastTool: object|null, model: string|null, effort: string|null }} state
 * @param {object} entry
 */
export function ingestAntigravityEntry(state, entry) {
  if (!entry || typeof entry !== "object") return;
  const type = entry.type;

  if (type === "USER_INPUT") {
    const raw = typeof entry.content === "string"
      ? entry.content
      : (typeof entry.text === "string" ? entry.text : (typeof entry.message === "string" ? entry.message : ""));
    const settingsChange = raw.match(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/i)?.[1];
    if (settingsChange) {
      const m = settingsChange.match(/model\s*[:=]\s*([^\s,<]+)/i);
      if (m) {
        state.model = m[1].trim();
      } else {
        const sel = settingsChange.match(/setting\s+`Model Selection`\s+from\s+(.+?)\s+to\s+([^\n<]+?)\.(?:\s|$)/i);
        if (sel) {
          const from = splitSelection(sel[1]);
          const to = splitSelection(sel[2]);
          state.model = to.model;
          if (to.effort) state.effort = to.effort;
          // "from None" is the session's first pick, not a switch.
          if (from.model && from.model.toLowerCase() !== "none") {
            if (from.model !== to.model) {
              state.items.push({ type: "notice", tone: "info", text: `Model set to ${to.model}` });
            } else if (to.effort && from.effort !== to.effort) {
              state.items.push({ type: "notice", tone: "info", text: `Effort set to ${to.effort}` });
            }
          }
        }
      }
    }
    let text = stripHarnessXml(raw);
    const images = Array.isArray(entry.media)
      ? entry.media.filter((m) => m && (!m.mime_type || String(m.mime_type).startsWith("image/"))).length
      : 0;
    if (/^\/(?:model|effort)\b/i.test(text) && !images) return;
    if (images && !/\[Image #\d+\]/.test(text)) {
      text = `${text}${text ? "\n\n" : ""}${images === 1 ? "🖼 1 image" : `🖼 ${images} images`}`;
    }
    if (!text) return;
    state.items.push({ type: "user", text });
    return;
  }

  if (type === "PLANNER_RESPONSE" || type === "EXECUTOR_RESPONSE" || type === "MODEL_RESPONSE") {
    if (typeof entry.model === "string" && entry.model.trim()) state.model = entry.model.trim();
    if (typeof entry.thinking === "string" && entry.thinking.trim()) {
      state.items.push({ type: "thought", text: entry.thinking.trim(), status: "done" });
    }
    if (Array.isArray(entry.tool_calls)) {
      for (const call of entry.tool_calls) {
        if (!call) continue;
        const name = call.name || call.function?.name || "tool";
        const input = parseToolArgs(call.arguments ?? call.input ?? call.function?.arguments);
        const classified = classifyTool(name, input);
        const tool = {
          type: "tool",
          name,
          input,
          action: classified.action,
          changedFiles: classified.changedFiles,
          title: toolTitle(name, input),
          detail: "",
          status: "running",
          hasFailure: false,
        };
        if (call.id) state.tools.set(call.id, tool);
        state.lastTool = tool;
        state.items.push(tool);
      }
    }
    if (typeof entry.content === "string" && entry.content.trim()) {
      const cleaned = entry.content.replace(/\n?<truncated \d+ bytes>\n?/g, "\n…\n").trim();
      if (cleaned) state.items.push({ type: "assistant", text: cleaned });
    }
    return;
  }

  if (type === "GENERIC") {
    const detail = clip(stripGenericTimestamps(entry.content || entry.output || ""));
    const tool = (entry.tool_call_id && state.tools.get(entry.tool_call_id)) || state.lastTool;
    if (tool) {
      tool.detail = detail;
      tool.status = entry.is_error ? "error" : "done";
      tool.hasFailure = Boolean(entry.is_error);
    }
    return;
  }

  if (type === "ERROR_MESSAGE") {
    const text = String(entry.error || entry.content || entry.message || "Error").trim();
    if (text) state.items.push({ type: "notice", tone: "error", text: clip(text) });
    return;
  }

  if (type === "WARNING_MESSAGE" || type === "SYSTEM_WARNING") {
    const text = String(entry.warning || entry.content || entry.message || "Warning").trim();
    if (text) state.items.push({ type: "notice", tone: "warning", text: clip(text) });
  }
}

const PY_LOCATE_AGY = [
  "import glob, os, re, sqlite3, subprocess, sys",
  "hint = sys.argv[1] if len(sys.argv) > 1 else ''",
  "pid = sys.argv[2] if len(sys.argv) > 2 else ''",
  "cwd = sys.argv[3] if len(sys.argv) > 3 else ''",
  "created_ms = int(float(sys.argv[4])) if len(sys.argv) > 4 and sys.argv[4] else 0",
  "base = os.path.expanduser('~/.gemini/antigravity-cli')",
  "brain = os.path.join(base, 'brain')",
  "def resolve_log(cid):",
  "    logs = os.path.join(brain, cid, '.system_generated', 'logs')",
  "    full = os.path.join(logs, 'transcript_full.jsonl')",
  "    if os.path.isfile(full): return full",
  "    comp = os.path.join(logs, 'transcript.jsonl')",
  "    if os.path.isfile(comp): return comp",
  "    return None",
  "if hint:",
  "    p = resolve_log(hint)",
  "    if p: print(p); sys.exit(0)",
  "def extract_cid(s):",
  "    m = re.search(r'/(?:presence/([0-9a-f-]+)\\.lock|conversations/([0-9a-f-]+)\\.db(?:-wal|-shm)?|brain/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:/|$))', s, re.I)",
  "    return (m.group(1) or m.group(2) or m.group(3)) if m else None",
  "if pid:",
  "    lock_id = None",
  "    fd_dir = f'/proc/{pid}/fd'",
  "    if os.path.isdir(fd_dir):",
  "        for entry in os.listdir(fd_dir):",
  "            try:",
  "                target = os.readlink(os.path.join(fd_dir, entry))",
  "                cid = extract_cid(target)",
  "                if cid: lock_id = cid; break",
  "            except Exception: pass",
  "    else:",
  "        try:",
  "            out = subprocess.check_output(['lsof', '-a', '-p', pid, '-Fn'], stderr=subprocess.DEVNULL, text=True)",
  "            for line in out.splitlines():",
  "                cid = extract_cid(line)",
  "                if cid: lock_id = cid; break",
  "        except Exception: pass",
  "    if lock_id:",
  "        p = resolve_log(lock_id)",
  "        if p: print(p)",
  "        sys.exit(0)",
  "def file_created_ms(path):",
  "    try:",
  "        bt = getattr(os.stat(path), 'st_birthtime', None)",
  "        if bt: return bt * 1000",
  "    except Exception: pass",
  "    return 0",
  "db_path = os.path.join(base, 'conversation_summaries.db')",
  "if os.path.isfile(db_path) and cwd:",
  "    try:",
  "        con = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)",
  "        rows = con.execute(\"SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = '' AND workspace_uris LIKE ? ORDER BY last_modified_time DESC LIMIT 5\", (f'%{cwd}%',)).fetchall()",
  "        con.close()",
  "        for (cid,) in rows:",
  "            p = resolve_log(cid)",
  "            if p and (created_ms <= 0 or file_created_ms(p) >= created_ms - 5000):",
  "                print(p); sys.exit(0)",
  "    except Exception: pass",
].join("\n");

/** Log of the conversation with this title that the process has open. */
const PY_NAMED_AGY = [
  "import os, re, sqlite3, subprocess, sys",
  "name, pid = sys.argv[1], sys.argv[2]",
  "base = os.path.expanduser('~/.gemini/antigravity-cli')",
  "fd = f'/proc/{pid}/fd'",
  "if os.path.isdir(fd):",
  "    names = []",
  "    for e in os.listdir(fd):",
  "        try: names.append(os.readlink(os.path.join(fd, e)))",
  "        except OSError: pass",
  "else:",
  "    names = subprocess.run(['lsof', '-a', '-p', pid, '-Fn'], capture_output=True, text=True).stdout.splitlines()",
  "opened = {m.group(1) for m in (re.search(r'conversations/([0-9a-f-]+)\\.db', n) for n in names) if m}",
  "cut = name.endswith('…') or name.endswith('...')",
  "head = name.rstrip('….') if cut else name",
  "con = sqlite3.connect(f'file:{base}/conversation_summaries.db?mode=ro', uri=True)",
  "for cid, title in con.execute('SELECT conversation_id, title FROM conversation_summaries ORDER BY last_modified_time DESC'):",
  "    title = re.split(r'\\s{2,}', title.strip())[0]",
  "    if cid not in opened or not (title.startswith(head) if cut else title == name): continue",
  "    for f in ('transcript_full.jsonl', 'transcript.jsonl'):",
  "        p = os.path.join(base, 'brain', cid, '.system_generated', 'logs', f)",
  "        if os.path.isfile(p): print(p); sys.exit(0)",
].join("\n");

const conversationOf = (path) => /\/brain\/([^/]+)\//.exec(path || "")?.[1] || null;

export class AntigravityTranscript {
  constructor(terminal) {
    this.terminal = terminal;
    this.machine = terminalMachine(terminal);
    this.path = null;
    this.lines = 0;
    this.offset = 0;
    this.changed = true;
    this.items = [];
    this.tools = new Map();
    this.lastTool = null;
    this.model = null;
    this.effort = null;
    this.miss = 0;
    this.pid = null;
    this.pidAt = 0;
    this.startLine = 1;
    this.hasEarlier = false;
    this.rawLines = [];
    this._blocks = null;
    this._working = null;
  }

  /**
   * Follows a `/new` or `/resume`: drops the old conversation and looks for
   * the resumed one by title, or for a transcript created after `since`.
   * @param {{kind: string, name: string|null, since: number, cwds: string[], pid: number|null}} change
   */
  async switchSession({ kind, name, since, cwds, pid }) {
    const oldId = conversationOf(this.path);
    let path = null;
    if (kind === "resume") {
      const on = this.machine ? { on: this.machine } : undefined;
      const res = name ? await exec("python3", ["-c", PY_NAMED_AGY, name, String(pid || "")], on) : null;
      path = res?.code === 0 ? res.stdout.trim() : "";
      if (!path) return;
    }
    this.reset();
    this.miss = 0;
    this.path = path;
    this.switched = kind === "new" ? { oldId, since, cwds } : null;
  }

  reset() {
    this.path = null;
    this.lines = 0;
    this.offset = 0;
    this.changed = true;
    this.startLine = 1;
    this.hasEarlier = false;
    this.rawLines = [];
    this.items = [];
    this.tools = new Map();
    this.lastTool = null;
    this.model = null;
    this.effort = null;
    this._blocks = null;
    this._working = null;
  }

  async locate() {
    if (this.path) return this.path;
    const now = Date.now();
    if (now - this.miss < 3000) return null;

    const term = terminals().find((t) => t.address === this.terminal);
    const cwd = term?.cwd || "";
    const createdMs = term?.created_ms || 0;
    const hint =
      (Array.isArray(term?.records) ? term.records : [])
        .slice()
        .reverse()
        .map((r) => String(r || "").match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i)?.[1])
        .find(Boolean) || "";

    if (!this.pid || now - this.pidAt > 3000) {
      try {
        const g = await hc(["get", this.terminal, "--json"]);
        if (g.code === 0 && g.stdout) {
          this.pid = JSON.parse(g.stdout)?.foreground?.pid || null;
          this.pidAt = now;
        }
      } catch (_e) {}
    }

    // After `/new` the process keeps the old conversation open: only a newer transcript counts.
    const sw = this.switched;
    let found = "";
    for (const dir of sw ? sw.cwds : [cwd]) {
      const args = sw
        ? [hint === sw.oldId ? "" : hint, "", dir, String(sw.since)]
        : [hint, String(this.pid || ""), dir, String(createdMs || 0)];
      const res = await exec("python3", ["-c", PY_LOCATE_AGY, ...args], this.machine ? { on: this.machine } : undefined);
      found = res.code === 0 ? res.stdout.trim() : "";
      if (sw?.oldId && conversationOf(found) === sw.oldId) found = "";
      if (found) break;
    }
    if (found) {
      this.miss = 0;
      this.path = found;
      return found;
    }
    this.miss = now;
    return null;
  }

  async refresh(agentWorking) {
    if (this.path && this.path.endsWith("/transcript.jsonl")) {
      const fullPath = `${this.path.slice(0, -"/transcript.jsonl".length)}/transcript_full.jsonl`;
      let hasFull = false;
      if (!this.machine) {
        try {
          await fs.access(fullPath);
          hasFull = true;
        } catch (_e) {}
      } else {
        const chk = await exec("test", ["-f", fullPath], { on: this.machine });
        hasFull = chk.code === 0;
      }
      if (hasFull) {
        this.reset();
        this.path = fullPath;
      }
    }
    const path = await this.locate();
    if (!path) {
      const changed = this._blocks === null || this._blocks.length > 0;
      this._blocks = [];
      return { blocks: this._blocks, changed };
    }
    const lines = await followJsonl(this, path);
    if (!lines) return null;
    for (const line of lines) {
      this.rawLines.push(line);
      if (!line) continue;
      try {
        ingestAntigravityEntry(this, JSON.parse(line));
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
    this.lastTool = null;
    for (const line of this.rawLines) {
      if (!line) continue;
      try {
        ingestAntigravityEntry(this, JSON.parse(line));
      } catch (_e) {}
    }
    this._blocks = this.blocks(this._working);
    return { blocks: this._blocks, changed: true, hasEarlier: this.hasEarlier };
  }

  blocks(agentWorking) {
    return itemsToBlocks(this.items, agentWorking);
  }
}
