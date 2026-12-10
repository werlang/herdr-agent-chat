// Pure helpers for the OpenCode store: one SQLite poll, per-message chat items,
// and a per-seq item cache. Kept free of the `herdr` module so tests can run
// under plain Node.
import { clip, textOf, toolTitle, classifyTool, stripHarnessXml } from "./transcript-blocks.js";

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * Extracts the latest OpenCode session id (`ses_...`) from `terminal.records`,
 * which Herdr may expose either as a keyed object (`{ "ses_...": {...} }`) or
 * as an array of strings.
 * @param {unknown} records
 * @returns {string|null}
 */
export function extractOpenCodeSessionId(records) {
  const entries = Array.isArray(records)
    ? records
    : records && typeof records === "object"
      ? Object.keys(records)
      : [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const match = String(entries[i] || "").match(/\b(ses_[A-Za-z0-9]+)\b/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Builds a SQLite title predicate. Terminal titles are often ellipsized
 * ("OC | Benefícios de mergear feat/agents-plu…"), so a trailing `…` or `...`
 * matches by prefix instead of exact equality.
 * @param {string} title
 * @returns {string}
 */
function titleClause(title) {
  const truncated = title.match(/^(.*?)(?:…|\.\.\.)$/);
  if (truncated && truncated[1].trim()) {
    const escaped = truncated[1].replace(/[\\%_]/g, "\\$&");
    return `title like ${q(`${escaped}%`)} escape '\\'`;
  }
  return `title = ${q(title)}`;
}

/**
 * Lowercases and collapses whitespace so TUI labels and catalogue names
 * compare the same way.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeModelLabel(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Resolves the catalogue entry for the model an OpenCode session is using.
 * The session store names the model by id, but before a session exists the TUI
 * footer is the only source, and it appends the provider name to the model
 * name ("DeepSeek V4.1 Flash 1017 OpenCode Go"), so an exact name match fails
 * and the picker cannot show its initial model or effort levels. A narrow
 * TUI also ellipsizes the name ("Muse Ember 1.1 F…"), which is accepted only
 * when the prefix names exactly one logical model.
 * @param {Array<{id?: string, modelID?: string, providerID?: string, name?: string}>} models
 * @param {Record<string, string>} providers providerID → display name
 * @param {string|null|undefined} label model id, catalogue name, or TUI footer label
 * @param {string|null} [providerHint] provider reported by the session, when known
 * @returns {object|null}
 */
export function resolveOpenCodeModel(models, providers, label, providerHint = null) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const wanted = normalizeModelLabel(label);
  if (!wanted) return null;

  const modelId = (m) => m.modelID || m.id || "";
  const modelName = (m) => normalizeModelLabel(m.name || modelId(m));
  const providerName = (id) => normalizeModelLabel(providers?.[id] || id || "");
  const matchesLabel = (m) =>
    [modelId(m), m.name].some((value) => normalizeModelLabel(value) === wanted);

  // The transcript's provider settles a duplicate model id across providers.
  const byProvider = providerHint
    ? models.find((m) => m.providerID === providerHint && matchesLabel(m))
    : null;
  if (byProvider) return byProvider;

  const exact = models.find(matchesLabel);
  if (exact) return exact;

  // A narrow TUI ellipsizes the footer name ("Muse Ember 1.1 F…"): the label
  // is a prefix of the catalogue name rather than the other way round. Accept
  // it only when it names exactly one logical model (duplicate entries of the
  // same model under different providers count as one, with the transcript's
  // provider winning), so a short shared prefix stays unresolved.
  const ellipsized = wanted.replace(/(?:…|\.\.\.)\s*$/, "");
  if (ellipsized !== wanted && ellipsized.length >= 4) {
    let pool = models.filter((m) => {
      const name = modelName(m);
      const id = normalizeModelLabel(modelId(m));
      return (name && name.startsWith(ellipsized)) || (id && id.startsWith(ellipsized));
    });
    if (providerHint) {
      const hinted = pool.filter((m) => m.providerID === providerHint);
      if (hinted.length) pool = [...hinted, ...pool.filter((m) => m.providerID !== providerHint)];
    }
    const byKey = new Map();
    for (const m of pool) {
      const key = `${modelName(m)}|${normalizeModelLabel(modelId(m))}`;
      if (!byKey.has(key)) byKey.set(key, m);
    }
    if (byKey.size === 1) return [...byKey.values()][0];
  }

  // A TUI footer label is "<model name> <provider name>". Keep the longest
  // matching name so "DeepSeek V4.1 Flash 1017" wins over a shorter prefix,
  // and require the remainder to be the provider's display name or id.
  let best = null;
  let partial = null;
  for (const m of models) {
    const name = modelName(m);
    if (!name || !wanted.startsWith(name)) continue;
    if (name.length > (partial?.score || 0)) partial = { score: name.length, model: m };
    const rest = wanted.slice(name.length).trim();
    if (!rest) continue;
    const matchesProvider = rest === providerName(m.providerID) || rest === normalizeModelLabel(m.providerID);
    if (!matchesProvider) continue;
    const score = name.length + (providerHint && m.providerID === providerHint ? 1000 : 0);
    if (!best || score > best.score) best = { score, model: m };
  }
  return best?.model || partial?.model || null;
}

/**
 * Duration of an assistant turn from its own timestamps. A running turn uses
 * its latest part time so the value is stable for the same row data.
 * @param {object} data
 * @returns {number} milliseconds, or 0 when the row carries no usable times
 */
export function messageWorkedMs(data) {
  const start = data?.time?.created;
  if (!Number.isFinite(start)) return 0;
  let end = data.time?.completed;
  if (!Number.isFinite(end)) {
    end = 0;
    for (const part of data.content || []) {
      const t = part?.time;
      const candidate = t?.completed ?? t?.ran ?? t?.created;
      if (Number.isFinite(candidate)) end = Math.max(end, candidate);
    }
  }
  return end > start ? end - start : 0;
}

/**
 * Chat items produced by one `session_message` row. The cache keys on `seq`,
 * so this must depend only on the row data (never on the current time).
 * @param {number} seq
 * @param {string} type
 * @param {object} data
 * @returns {{items: Array<object>, model: string|null, effort: string|null, hasModel: boolean}}
 */
export function messageItems(seq, type, data) {
  const items = [];
  if (type === "user") {
    const files = Array.isArray(data?.files) ? data.files.length : 0;
    let text = stripHarnessXml(data?.text || "");
    if (/^\/(?:models?|effort)\b/i.test(text)) return { items, model: null, effort: null, hasModel: false };
    if (files) text = `${text}${text ? "\n\n" : ""}${files === 1 ? "🖼 1 file" : `🖼 ${files} files`}`;
    if (text) items.push({ type: "user", text });
    return { items, model: null, effort: null, hasModel: false };
  }

  if (type !== "assistant") {
    const notice = noticeItem(seq, type, data);
    if (notice) items.push(notice);
    return { items, model: null, effort: null, hasModel: false };
  }

  const hasModel = Boolean(data?.model?.id) && Array.isArray(data?.content);
  const model = hasModel ? data.model.id : null;
  const effort = hasModel && data.model.variant && data.model.variant !== "default" ? data.model.variant : null;
  if (!Array.isArray(data?.content)) {
    const notice = noticeItem(seq, type, data);
    if (notice) items.push(notice);
    return { items, model: null, effort: null, hasModel: false };
  }

  const workedMs = messageWorkedMs(data);
  let lastText = null;
  for (const part of data.content) {
    if (part?.type === "reasoning" && part.text?.trim()) {
      lastText = null;
      items.push({ type: "thought", text: part.text, status: "done", turn: seq, workedMs });
    } else if (part?.type === "text" && part.text?.trim()) {
      if (lastText) lastText.text += `\n\n${part.text}`;
      else {
        lastText = { type: "assistant", text: part.text, seq, turn: seq };
        items.push(lastText);
      }
    } else if (part?.type === "tool") {
      const state = part.state || {};
      const status = state.status === "completed" ? "done" : state.status === "error" ? "error" : "running";
      const detail = clip(textOf(state.content) || state.output || state.error || "");
      const classified = classifyTool(part.name, state.input);
      lastText = null;
      items.push({
        type: "tool",
        name: part.name,
        input: state.input,
        action: classified.action,
        changedFiles: classified.changedFiles,
        title: toolTitle(part.name, state.input),
        detail,
        status,
        hasFailure: status === "error",
        turn: seq,
        workedMs,
      });
    }
  }
  const failure = noticeItem(seq, type, data);
  if (failure) items.push(failure);
  return { items, model, effort, hasModel };
}

/**
 * The one-line notice a non-chat row stands for, or null. Without these a
 * failed or interrupted turn just stops with nothing on screen.
 * - any row with `error.message` (provider timeouts, rate limits): an error;
 * - `idle` with outcome `interrupted`: the turn was stopped;
 * - `model-switched`: the session's model changed (picker, TUI or API);
 * - `compaction`: older context was summarised.
 * @param {number} seq
 * @param {string} type
 * @param {object} data
 * @returns {{type: "notice", tone: "error"|"info", text: string, seq: number, turn: number}|null}
 */
export function noticeItem(seq, type, data) {
  const make = (tone, text) => ({ type: "notice", tone, text, seq, turn: seq });
  const error = data?.error;
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  if (message) return make("error", message);
  if (type === "idle") {
    if (data?.outcome === "interrupted") return make("info", "Interrupted");
    if (data?.outcome === "failed") return make("error", "Turn failed");
    return null;
  }
  if (type === "model-switched" && data?.model?.id) {
    // OpenCode's effort is the model's variant; a row that keeps the model and
    // only changes the variant is an effort switch, worded like Claude's.
    const variant = data.model.variant || "default";
    const prev = data.previous;
    if (prev?.id === data.model.id && prev.providerID === data.model.providerID) {
      if ((prev.variant || "default") === variant) return null;
      return make("info", `Effort set to ${variant}`);
    }
    const suffix = variant !== "default" ? ` · ${variant}` : "";
    return make("info", `Model set to ${data.model.id}${suffix}`);
  }
  if (type === "compaction" && data?.status === "completed") {
    return make("info", "Earlier conversation compacted");
  }
  return null;
}

/**
 * Cache of `messageItems` results keyed by message `seq`. A poll recomputes
 * only rows whose raw JSON changed; collecting concatenates cached arrays.
 */
export class OpenCodeItemCache {
  constructor() {
    /** @type {Map<number, ReturnType<typeof messageItems>>} */
    this.bySeq = new Map();
    /** Number of rows recomputed since the last reset (per-poll metric). */
    this.rebuilds = 0;
  }

  clear() {
    this.bySeq.clear();
    this.rebuilds = 0;
  }

  /**
   * Recomputes and stores one row. Call only for a new or changed row.
   * @param {number} seq
   * @param {string} type
   * @param {object} data
   */
  set(seq, type, data) {
    const entry = messageItems(seq, type, data);
    this.bySeq.set(seq, entry);
    this.rebuilds += 1;
    return entry;
  }

  /**
   * Returns a cached row, computing it only when the cache has no entry.
   * @param {number} seq
   * @param {string} type
   * @param {object} data
   */
  get(seq, type, data) {
    return this.bySeq.get(seq) || this.set(seq, type, data);
  }

  /**
   * Flattens cached rows in `seq` order. Also reports the latest assistant
   * model, matching the old full `items()` scan.
   * @param {Map<number, {type: string, data: object}>} messages
   */
  collect(messages) {
    const items = [];
    let model = null;
    let effort = null;
    let hasModel = false;
    const seqs = [...messages.keys()].sort((a, b) => a - b);
    for (const seq of seqs) {
      const { type, data } = messages.get(seq);
      const entry = this.get(seq, type, data);
      if (entry.hasModel) {
        model = entry.model;
        effort = entry.effort;
        hasModel = true;
      }
      for (const item of entry.items) items.push(item);
    }
    return { items, model, effort, hasModel };
  }
}

/** Tells whether this store keeps message content in its own table (2.4+). */
export const OPENCODE_PARTS_QUERY = "select 1 as ok from sqlite_master where type = 'table' and name = 'session_part'";

/**
 * Columns of one `session_message` row `x`. OpenCode 2.4 leaves `content`
 * empty there and keeps each part in `session_part`; messages written before
 * the upgrade still carry theirs inline. A part changes without its message
 * row, so the row's time is the newest of both.
 * @param {boolean} parts whether the store has `session_part`
 */
function messageColumns(parts) {
  if (!parts) return "x.seq, x.type, x.time_updated, x.data";
  const own = "from session_part where session_id = x.session_id and message_id = x.id";
  return (
    `x.seq, x.type, max(x.time_updated, coalesce((select max(time_updated) ${own}), 0)) as time_updated, ` +
    `case when exists (select 1 ${own}) then json_set(x.data, '$.content', ` +
    `json((select json_group_array(json(p.data)) from (select data ${own} order by ordinal) p))) else x.data end as data`
  );
}

/**
 * One SQLite statement that resolves the session and returns its changed
 * messages in the same invocation. `kind` separates the session row from
 * message rows. When the resolved session differs from `knownSessionId`, all
 * of its rows are returned so a `/new` or `/resume` can start over.
 * @param {{title?: string|null, cwd?: string|null, since?: number, knownSessionId?: string|null}} input
 * @returns {string}
 */
export function buildOpenCodePollQuery({
  sessionId = null,
  title = "",
  cwd = null,
  since = 0,
  knownSessionId = null,
  minCreatedMs = 0,
  limit = 0,
  parts = false,
} = {}) {
  const minCreated = Number.isFinite(Number(minCreatedMs)) ? Math.max(0, Math.floor(Number(minCreatedMs))) : 0;
  const maxRows = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 0;
  const where = sessionId
    ? `id = ${q(sessionId)}`
    : [
        "parent_id is null",
        title ? titleClause(title) : null,
        !title && cwd ? `directory = ${q(cwd)}` : null,
        !title && minCreated > 0 ? `time_created >= ${minCreated}` : null,
      ]
        .filter(Boolean)
        .join(" and ");
  const orderBy = sessionId
    ? "time_updated desc"
    : title && cwd
      ? `(directory = ${q(cwd)}) desc, time_updated desc`
      : "time_updated desc";
  const sinceMs = Number.isFinite(Number(since)) ? Math.max(0, Math.floor(Number(since))) : 0;
  const changed = parts
    ? `(time_updated >= ${sinceMs} or id in (select message_id from session_part where session_id = (select id from s) and time_updated >= ${sinceMs}))`
    : `time_updated >= ${sinceMs}`;
  const messagesWhere = knownSessionId
    ? `session_id = (select id from s) and (${changed} or (select id from s) <> ${q(knownSessionId)})`
    : `session_id = (select id from s) and ${changed}`;
  const messagesLimit = maxRows > 0 ? ` order by seq desc limit ${maxRows}` : "";

  return (
    `with s as (select id, model from session_v2 where ${where} order by ${orderBy} limit 1), ` +
    `m as (select ${messageColumns(parts)} from (select * from session_message where ${messagesWhere}${messagesLimit}) x) ` +
    `select 0 as ord, 'session' as kind, s.id as id, s.model as model, null as seq, null as type, null as time_updated, null as data from s ` +
    `union all ` +
    `select 1 as ord, 'message' as kind, null as id, null as model, m.seq as seq, m.type as type, m.time_updated as time_updated, m.data as data from m ` +
    `order by ord, seq`
  );
}

export function buildOpenCodeEarlierQuery({ sessionId, beforeSeq, limit = 20, parts = false } = {}) {
  const maxRows = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : 20;
  const seqCutoff = Number.isFinite(Number(beforeSeq)) ? Math.floor(Number(beforeSeq)) : 0;
  return (
    `select ${messageColumns(parts)} from session_message x ` +
    `where session_id = ${q(sessionId)} and seq < ${seqCutoff} ` +
    `order by seq desc limit ${maxRows}`
  );
}
