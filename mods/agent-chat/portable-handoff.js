// Deterministic portable handoff: a budgeted Markdown digest of a chat feed,
// a complete plain-Markdown transcript, the prompt envelope that carries it to
// the next harness, and the private temp artifact holding the full transcript.
//
// Pure ESM: no `herdr` import. Remote/local file access is injected through
// `exec` so the same code runs under plain Node in tests.

import { agentReference } from "./agent-reference.js";
import { classifyTool } from "./transcript-blocks.js";
import { merge as mergeChanges, summarizeChanges } from "./change-stats.js";

/** Default digest character budget. */
export const DEFAULT_MAX_CHARS = 12000;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Base64 characters passed per exec argument; keeps each arg below MAX_ARG_STRLEN. */
const HANDOFF_CHUNK_CHARS = 50000;

/**
 * Clips text to at most `max` characters, ending with an ellipsis when cut.
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clipText(value, max) {
  const text = value == null ? "" : String(value);
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (text.length <= limit) return text;
  if (limit <= 0) return "";
  if (limit === 1) return "…";
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Resolves a previousRef string or agent info object into the reference line.
 * @param {unknown} previousRef
 * @returns {string}
 */
function resolvePreviousRef(previousRef) {
  if (!previousRef) return "";
  if (typeof previousRef === "string") return previousRef.trim();
  if (typeof previousRef === "object") {
    return agentReference(previousRef) || String(previousRef.ref || "").trim();
  }
  return String(previousRef).trim();
}

/** Normalizes a tool block so change-stats can classify its edits. */
function normalizedTool(tool) {
  if (!tool || typeof tool !== "object") return null;
  const classified = classifyTool(tool.name, tool.input, tool.title);
  return {
    ...tool,
    action: tool.action || classified.action,
    changedFiles: tool.changedFiles?.length ? tool.changedFiles : classified.changedFiles,
  };
}

/** Adds a FileChange-shaped entry, tolerating sparse objects. */
function changeEntries(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.file !== "string" || !item.file) continue;
    out.push({
      file: item.file,
      added: Number.isFinite(Number(item.added)) ? Number(item.added) : 0,
      removed: Number.isFinite(Number(item.removed)) ? Number(item.removed) : 0,
    });
  }
  return out;
}

/**
 * Collects and merges every edited file mentioned by reply `changes`,
 * `changedFiles`, and edit tools (single or grouped).
 * @param {Array<object>} blocks
 * @returns {Array<{file: string, added: number, removed: number}>}
 */
function collectEditedFiles(blocks) {
  const all = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== "object") continue;
    const explicitChanges = changeEntries(block.changes);
    if (explicitChanges.length > 0) {
      all.push(...explicitChanges);
      const seen = new Set(explicitChanges.map((c) => c.file));
      if (Array.isArray(block.changedFiles)) {
        for (const file of block.changedFiles) {
          if (typeof file === "string" && file && !seen.has(file)) all.push({ file, added: 0, removed: 0 });
        }
      }
      continue;
    }
    if (block.type === "tool") {
      const tool = normalizedTool(block);
      if (tool) all.push(...summarizeChanges([tool]));
      continue;
    }
    if (block.type === "tool_group" || block.type === "worked") {
      const tools = (Array.isArray(block.tools) ? block.tools : []).map(normalizedTool).filter(Boolean);
      if (tools.length > 0) all.push(...summarizeChanges(tools));
      else if (Array.isArray(block.changedFiles)) {
        for (const file of block.changedFiles) {
          if (typeof file === "string" && file) all.push({ file, added: 0, removed: 0 });
        }
      }
      continue;
    }
    if (Array.isArray(block.changedFiles)) {
      for (const file of block.changedFiles) {
        if (typeof file === "string" && file) all.push({ file, added: 0, removed: 0 });
      }
    }
  }
  return mergeChanges(all);
}

/**
 * Groups canonical feed blocks into turns, each starting at a `user` block.
 * Leading blocks before any user prompt form an initial user-less turn.
 * @param {Array<object>} blocks
 * @returns {Array<{user: object|null, assistants: object[], worked: object[], notices: object[], thoughts: object[]}>}
 */
function buildTurns(blocks) {
  const turns = [];
  const newTurn = () => ({ user: null, assistants: [], worked: [], notices: [], thoughts: [] });
  let current = null;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "user") {
      current = newTurn();
      current.user = block;
      turns.push(current);
      continue;
    }
    if (!current) {
      current = newTurn();
      turns.push(current);
    }
    if (block.type === "assistant") current.assistants.push(block);
    else if (block.type === "notice") current.notices.push(block);
    else if (block.type === "thought") current.thoughts.push(block);
    else if (block.type === "tool" || block.type === "tool_group" || block.type === "worked") {
      current.worked.push(block);
    }
  }
  return turns;
}

/** One-line summary of a worked/tool block for Markdown rendering. */
function workedLine(block) {
  if (!block || typeof block !== "object") return "";
  if (block.type === "tool") {
    const title = String(block.title || block.name || block.action || "tool").trim();
    const failed = block.hasFailure || block.status === "error" || block.status === "failed";
    return failed ? `${title} (failed)` : title;
  }
  if (block.type === "tool_group") {
    const summary = String(block.summary || "").trim();
    const failed = (block.tools || [])
      .filter((t) => t?.hasFailure || t?.status === "error" || t?.status === "failed")
      .map((t) => String(t.title || t.name || "tool").trim())
      .filter(Boolean);
    const parts = [];
    if (summary) parts.push(summary);
    if (failed.length > 0) parts.push(`failed: ${failed.join(", ")}`);
    return parts.join(" — ");
  }
  return String(block.summary || block.text || block.title || "").trim();
}

/** Compact worked summary for the digest. */
function workedDigestLine(blocks) {
  const lines = [];
  for (const block of blocks || []) {
    const line = workedLine(block);
    if (line) lines.push(line);
  }
  return lines.join("; ");
}

/** Complete plain-Markdown transcript of every turn, without truncation. */
function renderFullTranscript(turns, { fromLabel, toLabel, previousRef, handoffPath }) {
  const lines = ["# Portable handoff transcript"];
  if (fromLabel || toLabel) lines.push("", `From: ${fromLabel || "unknown"} → To: ${toLabel || "unknown"}`);
  if (previousRef) lines.push(`Previous terminal: ${previousRef}`);
  if (handoffPath) lines.push(`Artifact: ${handoffPath}`);
  if (turns.length === 0) lines.push("", "_No conversation turns._");
  turns.forEach((turn, index) => {
    lines.push("", `## Turn ${index + 1}`, "");
    if (turn.user) {
      lines.push("**User:**", "", String(turn.user.text ?? ""), "");
    }
    for (const block of turn.worked) {
      const line = workedLine(block);
      if (line) lines.push(`- Worked: ${line}`);
    }
    for (const notice of turn.notices) {
      if (!notice?.text) continue;
      const tone = notice.tone ? ` (${notice.tone})` : "";
      lines.push(`- Notice${tone}: ${notice.text}`);
    }
    for (const assistant of turn.assistants) {
      if (!assistant?.text) continue;
      lines.push("", "**Assistant:**", "", String(assistant.text), "");
    }
    const changes = collectEditedFiles(
      [...turn.assistants, ...turn.worked].filter(Boolean)
    );
    if (changes.length > 0) {
      lines.push("", `**Edited files:** ${changes.map(formatFileChange).join(", ")}`);
    }
  });
  return lines.join("\n").trimEnd();
}

/** Formats one file change as `path (+A −R)`, or just the path without counts. */
function formatFileChange(change) {
  const counts = change.added || change.removed ? ` (+${change.added} −${change.removed})` : "";
  return `${change.file}${counts}`;
}

/** Digest header naming the handoff parties; details live in the envelope. */
function renderHeader({ fromLabel, toLabel }, limit) {
  const labelCap = Math.min(80, Math.max(16, Math.floor(limit * 0.09)));
  const lines = ["# Handoff context"];
  if (fromLabel || toLabel) {
    lines.push(`From: ${clipText(fromLabel || "unknown", labelCap)} → ${clipText(toLabel || "unknown", labelCap)}`);
  }
  return lines.join("\n");
}

/** Edited files section bounded to `budget` characters. */
function renderEditedFilesSection(changes, budget) {
  if (changes.length === 0) return "";
  const title = "## Edited files\n";
  if (budget <= title.length + 8) return "";
  const lines = [];
  let used = title.length;
  let shown = 0;
  for (const change of changes) {
    const line = `- ${clipText(change.file, 240)}${change.added || change.removed ? ` (+${change.added} −${change.removed})` : ""}\n`;
    const remaining = changes.length - shown;
    // Leave room for the overflow line when more files remain after this one.
    const reserve = remaining > 1 ? 28 : 0;
    if (used + line.length + reserve > budget) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  if (shown === 0) {
    const first = `- ${clipText(changes[0].file, Math.max(12, budget - title.length - 4))}\n`;
    return title + first;
  }
  const extra = changes.length - shown;
  if (extra > 0) {
    const overflow = `- … and ${extra} more ${extra === 1 ? "file" : "files"}\n`;
    if (used + overflow.length <= budget) lines.push(overflow);
  }
  return title + lines.join("").trimEnd();
}

/** Digest rendering of one turn, with per-field text caps. */
function renderTurnDigest(turn, index, { includeUser = true, textCap = 2000 } = {}) {
  const lines = [`### Turn ${index + 1}`];
  if (includeUser && turn.user?.text) lines.push(`**User:** ${clipText(turn.user.text, textCap)}`);
  const worked = workedDigestLine(turn.worked);
  if (worked) lines.push(`**Worked:** ${clipText(worked, Math.min(textCap, 500))}`);
  for (const notice of turn.notices) {
    if (!notice?.text) continue;
    const tone = notice.tone ? ` (${notice.tone})` : "";
    lines.push(`**Notice${tone}:** ${clipText(notice.text, Math.min(textCap, 600))}`);
  }
  for (const assistant of turn.assistants) {
    if (!assistant?.text) continue;
    lines.push(`**Assistant:** ${clipText(assistant.text, textCap)}`);
  }
  return lines.join("\n");
}

/**
 * Omission marker pointing at the artifact and the live previous terminal.
 * When `cap` is tight, both references keep a share instead of one crowding
 * the other out.
 */
function renderOmissionMarker(omitted, { handoffPath, previousRef }, cap = 600) {
  const limit = Math.max(0, Math.floor(Number(cap) || 0));
  const pathText = String(handoffPath ?? "").trim();
  const refText = String(previousRef ?? "").trim();
  const head = `_… ${omitted} earlier ${omitted === 1 ? "turn" : "turns"} omitted; `;
  const pathLabel = pathText ? "full transcript: " : "";
  const refLabel = refText ? `${pathText ? " · " : ""}previous (inspect via hc): ` : "";
  const tail = "._";
  const inline = `${head}${pathLabel}${pathText}${refLabel}${refText}${tail}`;
  if (inline.length <= limit) return inline;
  const fixed = head.length + pathLabel.length + refLabel.length + tail.length;
  const bodyBudget = limit - fixed;
  if (!pathText || !refText) {
    return clipText(inline, limit);
  }
  if (bodyBudget < 8) return clipText(inline, limit);
  // Keep the artifact path whole when possible; the reference line is longer.
  const pathShare = Math.min(pathText.length, Math.max(4, bodyBudget - 8));
  const refShare = Math.max(4, bodyBudget - pathShare);
  const clippedPath = clipText(pathText, pathShare);
  const clippedRef = clipText(refText, refShare);
  return clipText(`${head}${pathLabel}${clippedPath}${refLabel}${clippedRef}${tail}`, limit);
}

/**
 * Builds a deterministic, budgeted Markdown digest of canonical feed blocks,
 * plus the complete plain-Markdown transcript.
 *
 * Priority: initial user goal, edited files summary, then the newest turns;
 * omitted middle turns are replaced by a marker pointing at `handoffPath` and
 * `previousRef`. `digest.length <= maxChars` is guaranteed.
 *
 * @param {object} options
 * @param {Array<object>} [options.blocks] canonical agent-chat feed blocks
 * @param {number} [options.maxChars]
 * @param {string|object} [options.previousRef] reference line (or agentReference info)
 * @param {string} [options.handoffPath]
 * @param {string} [options.fromLabel]
 * @param {string} [options.toLabel]
 * @returns {{ digest: string, fullTranscript: string, stats: { totalTurns: number, includedTurns: number, omittedTurns: number, charCount: number, editedFiles: Array<{file: string, added: number, removed: number}> } }}
 */
export function buildPortableDigest({
  blocks = [],
  maxChars = DEFAULT_MAX_CHARS,
  previousRef = "",
  handoffPath = "",
  fromLabel = "",
  toLabel = "",
} = {}) {
  const limitValue = Number(maxChars);
  const limit = Math.max(1, Math.floor(Number.isFinite(limitValue) ? limitValue : DEFAULT_MAX_CHARS));
  const turns = buildTurns(blocks);
  const editedFiles = collectEditedFiles(blocks);
  const ref = resolvePreviousRef(previousRef);
  const labels = {
    fromLabel: String(fromLabel ?? "").trim(),
    toLabel: String(toLabel ?? "").trim(),
  };
  const artifact = String(handoffPath ?? "").trim();

  const fullTranscript = renderFullTranscript(turns, {
    ...labels,
    previousRef: ref,
    handoffPath: artifact,
  });

  const header = renderHeader(labels, limit);
  const baseParts = [header];

  const goalTurnIndex = turns.findIndex((t) => t.user);
  const goalText = goalTurnIndex >= 0 ? String(turns[goalTurnIndex].user.text ?? "") : "";
  if (goalText.trim()) {
    const goalCap = Math.min(2000, Math.max(60, Math.floor(limit * 0.2)));
    baseParts.push(`## Initial goal\n\n${clipText(goalText, goalCap)}`);
  }

  const filesBudget = Math.min(4000, Math.max(45, Math.floor(limit * 0.12)));
  const filesSection = renderEditedFilesSection(editedFiles, filesBudget);
  if (filesSection) baseParts.push(filesSection);

  const renderWith = (selected, marker) => {
    const parts = [...baseParts];
    if (marker) parts.push(marker);
    for (const item of selected) parts.push(item.text);
    return parts.join("\n\n");
  };

  const baseLen = renderWith([], "").length;
  let remaining = limit - baseLen;
  const textCap = Math.min(4000, Math.max(120, Math.floor(limit * 0.45)));
  const selected = []; // newest first while selecting
  const selectedIndices = new Set();

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    // A goal-only turn is already fully represented by the initial-goal section.
    if (
      i === goalTurnIndex &&
      turn.assistants.length === 0 &&
      turn.worked.length === 0 &&
      turn.notices.length === 0
    ) {
      continue;
    }
    const includeUser = i !== goalTurnIndex;
    let text = renderTurnDigest(turn, i, { includeUser, textCap });
    const sep = selected.length > 0 || baseParts.length > 0 ? 2 : 0;
    const available = remaining - sep;
    if (available <= 0) break;
    if (text.length > available) {
      if (selected.length > 0) break;
      const smallCap = Math.max(30, Math.floor(available * 0.35));
      text = clipText(renderTurnDigest(turn, i, { includeUser, textCap: smallCap }), available);
      if (!text) break;
    }
    selected.unshift({ index: i, text });
    selectedIndices.add(i);
    remaining = available - text.length;
  }

  const shown = new Set(selectedIndices);
  if (goalTurnIndex >= 0 && goalText.trim()) shown.add(goalTurnIndex);

  let omitted = Math.max(0, turns.length - shown.size);
  let marker = "";
  let markerCap = Math.min(600, Math.max(90, Math.floor(limit * 0.28)));

  // Fit the omission marker by dropping oldest recent turns, then clipping the
  // newest turn, and only as a last resort shortening the marker itself.
  if (omitted > 0) {
    while (omitted > 0) {
      marker = renderOmissionMarker(omitted, { handoffPath: artifact, previousRef: ref }, markerCap);
      const total = renderWith(selected, marker).length;
      if (total <= limit) break;
      if (selected.length > 1) {
        const dropped = selected.shift();
        shown.delete(dropped.index);
        omitted = Math.max(0, turns.length - shown.size);
        continue;
      }
      if (selected.length === 1) {
        const excess = total - limit;
        const target = selected[0].text.length - excess;
        if (target >= 24) {
          selected[0].text = clipText(selected[0].text, target);
          continue;
        }
        const dropped = selected.shift();
        shown.delete(dropped.index);
        omitted = Math.max(0, turns.length - shown.size);
        continue;
      }
      if (markerCap > 60) {
        markerCap = Math.max(60, markerCap - 24);
        continue;
      }
      if (markerCap > 0) {
        const next = Math.max(0, markerCap - 16);
        if (next === markerCap) break;
        markerCap = next;
        continue;
      }
      break;
    }
  }
  let digest = renderWith(selected, marker);
  if (digest.length > limit) digest = clipText(digest, limit);

  const includedTurns = Math.min(turns.length, shown.size);
  return {
    digest,
    fullTranscript,
    stats: {
      totalTurns: turns.length,
      includedTurns,
      omittedTurns: omitted,
      charCount: digest.length,
      editedFiles,
    },
  };
}

/** Pure-JS UTF-8 base64 encoder (Herdr's Buffer#toString base64 returns ""). */
function utf8ToBase64(text) {
  const source = String(text ?? "");
  const bytes = [];
  for (let i = 0; i < source.length; i++) {
    let code = source.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else {
      bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const hasSecond = i + 1 < bytes.length;
    const hasThird = i + 2 < bytes.length;
    const triple = (bytes[i] << 16) | ((hasSecond ? bytes[i + 1] : 0) << 8) | (hasThird ? bytes[i + 2] : 0);
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += hasSecond ? BASE64_ALPHABET[(triple >> 6) & 63] : "=";
    out += hasThird ? BASE64_ALPHABET[triple & 63] : "=";
  }
  return out;
}

/** Splits text into base64 chunks that stay below the per-argument exec limit. */
function encodeBase64Chunks(text) {
  const encoded = utf8ToBase64(text);
  if (!encoded) return [""];
  const chunks = [];
  for (let i = 0; i < encoded.length; i += HANDOFF_CHUNK_CHARS) {
    chunks.push(encoded.slice(i, i + HANDOFF_CHUNK_CHARS));
  }
  return chunks;
}

/** Content written to handoff.md: digest (when present) plus full transcript. */
function artifactContent(fullTranscript, digest) {
  const full = typeof fullTranscript === "string" ? fullTranscript.trimEnd() : "";
  const summary = typeof digest === "string" ? digest.trimEnd() : "";
  if (summary && full) return `${summary}\n\n---\n\n${full}\n`;
  if (full) return `${full}\n`;
  if (summary) return `${summary}\n`;
  return "\n";
}

/**
 * Creates a private temp directory on `{ on }` and writes `handoff.md` there.
 * Content goes over base64 args (no shell interpolation of quotes, backticks,
 * `$` or newlines) and is written with private permissions.
 * @param {object} options
 * @param {(command: string, args: string[], options: { on: string|null }) => Promise<{code: number, stdout?: string, stderr?: string}>} options.exec
 * @param {string|null} [options.on] remote machine, or null/undefined for local
 * @param {string} [options.fullTranscript]
 * @param {string} [options.digest]
 * @returns {Promise<{path: string}>}
 */
export async function writeHandoffArtifact({
  exec,
  on = null,
  fullTranscript = "",
  digest = "",
} = {}) {
  if (typeof exec !== "function") throw new Error("writeHandoffArtifact requires an exec function.");
  const target = on ?? null;
  let temp;
  try {
    temp = await exec("mktemp", ["-d", "/tmp/herdr-handoff.XXXXXXXX"], { on: target });
  } catch (err) {
    throw new Error(`Could not create handoff directory: ${err instanceof Error ? err.message : String(err)}`);
  }
  const dir = String(temp?.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!temp || temp.code !== 0 || !dir) {
    const detail = [temp?.stderr, temp?.stdout]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(" ");
    throw new Error(detail ? `Could not create handoff directory: ${detail}` : "Could not create handoff directory.");
  }
  const path = /[\\/]handoff\.md$/i.test(dir) ? dir : `${dir.replace(/[\\/]+$/, "")}/handoff.md`;
  const chunks = encodeBase64Chunks(artifactContent(fullTranscript, digest));
  const script =
    'umask 077; target="$1"; shift; (for c in "$@"; do printf "%s" "$c"; done | (base64 -d 2>/dev/null || base64 -D)) > "$target"';
  let written;
  try {
    written = await exec("sh", ["-c", script, "handoff", path, ...chunks], { on: target });
  } catch (err) {
    throw new Error(`Could not write handoff artifact: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!written || written.code !== 0) {
    const detail = [written?.stderr, written?.stdout]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(" ");
    throw new Error(
      detail ? `Could not write handoff artifact: ${detail}` : `Could not write handoff artifact at ${path}.`
    );
  }
  return { path };
}

/** Escapes text for a double-quoted XML attribute value. */
function escapeAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
    .replace(/\t/g, "&#9;");
}

/** Unescapes an XML attribute value. */
function unescapeAttr(value) {
  return String(value ?? "")
    .replace(/&#13;/g, "\r")
    .replace(/&#10;/g, "\n")
    .replace(/&#9;/g, "\t")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Parses `name="value"` attributes from an envelope tag. */
function parseAttributes(text) {
  const attrs = {};
  const re = /([A-Za-z_][\w:-]*)\s*=\s*"([^"]*)"/g;
  for (const m of String(text ?? "").matchAll(re)) attrs[m[1]] = unescapeAttr(m[2]);
  return attrs;
}

/**
 * Wraps a digest in a `<handoff-context>` envelope followed by two newlines
 * and the clean user prompt. Names the previous terminal and the
 * full transcript artifact, and makes clear the previous terminal is
 * inspectable with `hc`.
 * @param {object} options
 * @param {string} [options.userPrompt]
 * @param {string} [options.digest]
 * @param {string|object} [options.previousRef]
 * @param {string} [options.handoffPath]
 * @param {string} [options.fromLabel]
 * @param {string} [options.toLabel]
 * @returns {string}
 */
export function wrapHandoffPrompt({
  userPrompt = "",
  digest = "",
  previousRef = "",
  handoffPath = "",
  fromLabel = "",
  toLabel = "",
} = {}) {
  const ref = resolvePreviousRef(previousRef);
  const from = String(fromLabel ?? "").trim();
  const to = String(toLabel ?? "").trim();
  const path = String(handoffPath ?? "").trim();
  const safeDigest = String(digest ?? "").replace(/<\/handoff-context>/gi, "&lt;/handoff-context&gt;");
  const body = [
    `## Handoff context${from || to ? ` (${from || "unknown"} → ${to || "unknown"})` : ""}`,
    "",
    "The previous terminal can be inspected via `hc get` and `hc read` using this reference. Its agent has handed over and may already be closed, so do not rely on `hc send` or `hc wait`:",
    ref || "(reference unavailable)",
    "",
    `Full transcript artifact: ${path || "(not saved)"}`,
    "",
    safeDigest,
  ].join("\n");
  const attrs = [
    `from-label="${escapeAttr(from)}"`,
    `to-label="${escapeAttr(to)}"`,
    `previous-ref="${escapeAttr(ref)}"`,
    `handoff-path="${escapeAttr(path)}"`,
  ].join(" ");
  return `<handoff-context ${attrs}>\n${body}\n</handoff-context>\n\n${String(userPrompt ?? "")}`;
}

/**
 * Strips a leading `<handoff-context>` envelope when present and returns the
 * clean prompt plus parsed metadata. Any other text, including `<context>`
 * blocks and special characters, is preserved untouched.
 * @param {unknown} text
 * @returns {{ prompt: string, hasHandoff: boolean, meta: { fromLabel: string, toLabel: string, previousRef: string, handoffPath: string, attributes: Record<string, string>, body: string } | null }}
 */
export function unwrapHandoffPrompt(text) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const match = /^\uFEFF?\s*<handoff-context\b([^>]*)>([\s\S]*?)<\/handoff-context>/.exec(raw);
  if (!match) return { prompt: raw, hasHandoff: false, meta: null };
  const attrs = parseAttributes(match[1]);
  const meta = {
    fromLabel: attrs["from-label"] ?? attrs.fromLabel ?? attrs.from ?? "",
    toLabel: attrs["to-label"] ?? attrs.toLabel ?? attrs.to ?? "",
    previousRef: attrs["previous-ref"] ?? attrs.previousRef ?? "",
    handoffPath: attrs["handoff-path"] ?? attrs.handoffPath ?? attrs.path ?? "",
    attributes: attrs,
    body: match[2].trim(),
  };
  let rest = raw.slice(match[0].length);
  if (rest.startsWith("\r\n\r\n")) rest = rest.slice(4);
  else if (rest.startsWith("\n\n")) rest = rest.slice(2);
  else if (rest.startsWith("\r\n")) rest = rest.slice(2);
  else if (rest.startsWith("\n")) rest = rest.slice(1);
  return { prompt: rest, hasHandoff: true, meta };
}
