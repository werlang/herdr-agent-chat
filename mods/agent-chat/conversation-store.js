// Multi-generation conversation store: agnostic conversations promoted from
// existing terminals, generations appended across harness switches with
// bounded frozen snapshots and seams, and a single-key persistent LRU store.
//
// Pure ESM: no `herdr` import. `storage` (`{ get, set }`, sync or async) is
// injected so persistence runs under plain Node in tests.

import { normalizeHarnessId } from "./harness-registry.js";

/** Storage key holding every persisted conversation. */
export const CONVERSATIONS_STORAGE_KEY = "agent-chat.conversations.v1";

/** Maximum number of persisted conversations; oldest saved are dropped. */
export const MAX_CONVERSATIONS = 30;

/** Bounds for one generation's frozen block snapshot. */
const MAX_FROZEN_BLOCKS = 400;
const MAX_FROZEN_STRING = 20000;
const MAX_FROZEN_TOTAL_CHARS = 120000;

let idCounter = 0;

/** Creates a unique, compact identifier. */
function makeId(prefix) {
  idCounter += 1;
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${stamp}-${idCounter.toString(36)}${rand}`;
}

/** Current time as an ISO string. */
function nowIso() {
  return new Date().toISOString();
}

/** Plain deep clone (drops functions/undefined; inputs are plain data). */
function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/** Recursively bounds string and array sizes inside a frozen block. */
function sanitizeValue(value, depth) {
  if (depth > 8) return undefined;
  if (typeof value === "string") {
    return value.length > MAX_FROZEN_STRING ? `${value.slice(0, MAX_FROZEN_STRING - 1)}…` : value;
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "undefined") return undefined;
    if (typeof value === "bigint") return String(value);
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 200)
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = sanitizeValue(item, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/**
 * Clones and bounds a block snapshot so stored conversations stay small:
 * per-string and per-array caps, at most MAX_FROZEN_BLOCKS blocks, and a total
 * serialized budget keeping the newest blocks when over it.
 * @param {Array<object>} blocks
 * @returns {Array<object>}
 */
function sanitizeFrozenBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  const clean = blocks
    .slice(-MAX_FROZEN_BLOCKS)
    .map((block) => sanitizeValue(block, 0))
    .filter((block) => block && typeof block === "object");
  const kept = [];
  let used = 2;
  for (let i = clean.length - 1; i >= 0; i--) {
    let size;
    try {
      size = JSON.stringify(clean[i]).length + 1;
    } catch (_err) {
      continue;
    }
    if (kept.length > 0 && used + size > MAX_FROZEN_TOTAL_CHARS) break;
    kept.push(clean[i]);
    used += size;
  }
  return kept.reverse();
}

/** Model display name for a generation or seam. */
function modelNameOf(generation) {
  if (!generation || typeof generation !== "object") return "";
  return String(generation.modelLabel || generation.modelId || "");
}

/** Normalizes a generation, preserving valid fields and filling defaults. */
function normalizeGeneration(generation, index = 0) {
  if (!generation || typeof generation !== "object") return null;
  const clean = clone(generation);
  clean.id = typeof clean.id === "string" && clean.id ? clean.id : `gen-${index + 1}`;
  clean.harness = normalizeHarnessId(clean.harness);
  clean.modelId = clean.modelId ?? null;
  clean.modelLabel = clean.modelLabel ?? "";
  clean.providerID = clean.providerID ?? null;
  clean.effort = clean.effort ?? null;
  clean.terminal = clean.terminal ?? null;
  clean.owned = clean.owned === true;
  clean.sessionRef = clean.sessionRef ?? null;
  clean.startedAt = clean.startedAt || "";
  clean.frozenBlocks = Array.isArray(clean.frozenBlocks) ? clean.frozenBlocks : [];
  clean.seam = clean.seam && typeof clean.seam === "object" ? clean.seam : null;
  return clean;
}

/** Normalizes a stored conversation; returns null when unusable. */
function normalizeConversation(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return null;
  if (!Array.isArray(raw.generations)) return null;
  const clean = clone(raw);
  clean.version = 1;
  clean.machine = clean.machine ?? null;
  clean.cwd = typeof clean.cwd === "string" ? clean.cwd : "";
  clean.createdAt = clean.createdAt || "";
  clean.updatedAt = clean.updatedAt || clean.createdAt || "";
  clean.generations = clean.generations.map((gen, index) => normalizeGeneration(gen, index)).filter(Boolean);
  const active = Number.isInteger(clean.activeIndex) ? clean.activeIndex : clean.generations.length - 1;
  clean.activeIndex =
    clean.generations.length === 0 ? -1 : Math.max(0, Math.min(clean.generations.length - 1, active));
  return clean;
}

/** Fills missing seam fields from the generations it joins. */
function normalizeSeam(seam, previous, generation, generationId) {
  if (!seam || typeof seam !== "object") return null;
  const clean = clone(seam);
  if (!clean.id) clean.id = `seam-${generationId}`;
  if (clean.fromHarness == null) clean.fromHarness = previous?.harness || "";
  if (clean.fromModel == null) clean.fromModel = modelNameOf(previous);
  if (clean.toHarness == null) clean.toHarness = generation?.harness || "";
  if (clean.toModel == null) clean.toModel = modelNameOf(generation);
  if (clean.fromTerminal == null) clean.fromTerminal = previous?.terminal ?? null;
  if (clean.handoffPath == null) clean.handoffPath = "";
  if (clean.digestPreview == null) clean.digestPreview = "";
  if (clean.at == null) clean.at = generation?.startedAt ?? null;
  return clean;
}

/** Reads the persisted conversation list, ignoring corrupt or missing data. */
async function readStore(storage) {
  const empty = { version: 1, conversations: [] };
  if (!storage || typeof storage.get !== "function") return empty;
  let raw;
  try {
    raw = await storage.get(CONVERSATIONS_STORAGE_KEY);
  } catch (_err) {
    return empty;
  }
  if (raw == null) return empty;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (_err) {
      return empty;
    }
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.conversations) ? raw.conversations : [];
  const conversations = [];
  for (const item of list) {
    const conversation = normalizeConversation(item);
    if (conversation) conversations.push(conversation);
  }
  return { version: 1, conversations: conversations.slice(-MAX_CONVERSATIONS) };
}

/**
 * Writes the store; returns the conversation for chaining convenience.
 * @param {object} storage
 * @param {{version: number, conversations: Array<object>}} store
 */
async function writeStore(storage, store) {
  const capped = {
    version: 1,
    conversations: store.conversations.slice(-MAX_CONVERSATIONS),
  };
  if (storage && typeof storage.set === "function") {
    await storage.set(CONVERSATIONS_STORAGE_KEY, capped);
  }
}

/**
 * Creates an empty, harness-agnostic conversation.
 * @param {object} options
 * @param {string} options.id
 * @param {string|null} [options.machine]
 * @param {string} [options.cwd]
 * @returns {object}
 */
export function createConversation({ id, machine = null, cwd = "" } = {}) {
  const now = nowIso();
  return {
    version: 1,
    id: typeof id === "string" && id ? id : makeId("conv"),
    machine: machine ?? null,
    cwd: String(cwd ?? ""),
    createdAt: now,
    updatedAt: now,
    activeIndex: -1,
    generations: [],
  };
}

/**
 * Creates a conversation seeded with an existing terminal as generation 0.
 * `owned` defaults to false so an external terminal is never treated as the
 * chat's to clean up.
 * @param {object} options
 * @param {string} options.id
 * @param {string} options.terminal
 * @param {string} options.harness
 * @param {string|null} [options.modelId]
 * @param {string} [options.modelLabel]
 * @param {string|null} [options.providerID]
 * @param {string|null} [options.effort]
 * @param {string|null} [options.machine]
 * @param {string} [options.cwd]
 * @param {boolean} [options.owned]
 * @returns {object}
 */
export function promoteTerminalConversation({
  id,
  terminal,
  harness,
  modelId = null,
  modelLabel = "",
  providerID = null,
  effort = null,
  machine = null,
  cwd = "",
  owned = false,
  sessionRef = null,
} = {}) {
  const conv = createConversation({ id, machine, cwd });
  const generation = {
    id: makeId("gen"),
    harness: normalizeHarnessId(harness),
    modelId: modelId ?? null,
    modelLabel: String(modelLabel ?? ""),
    providerID: providerID ?? null,
    effort: effort ?? null,
    terminal: terminal ?? null,
    owned: Boolean(owned),
    sessionRef: sessionRef ?? null,
    startedAt: conv.createdAt,
    frozenBlocks: [],
    seam: null,
  };
  conv.generations = [generation];
  conv.activeIndex = 0;
  return conv;
}

/**
 * Appends a new active generation, freezing the given snapshot onto the
 * previous active generation. Returns a cleanly cloned, updated conversation
 * and leaves `conv` untouched.
 * @param {object} conv
 * @param {object} generation
 * @param {string} generation.harness
 * @param {string|null} [generation.modelId]
 * @param {string} [generation.modelLabel]
 * @param {string|null} [generation.providerID]
 * @param {string|null} [generation.effort]
 * @param {string|null} [generation.terminal]
 * @param {boolean} [generation.owned]
 * @param {string|null} [generation.sessionRef]
 * @param {Array<object>|null} [generation.frozenBlocksOfPrev]
 * @param {object|null} [generation.seam]
 * @returns {object}
 */
export function appendGeneration(
  conv,
  {
    harness,
    modelId = null,
    modelLabel = "",
    providerID = null,
    effort = null,
    terminal = null,
    owned = true,
    sessionRef = null,
    frozenBlocksOfPrev = null,
    seam = null,
  } = {}
) {
  if (!conv || typeof conv !== "object") throw new Error("appendGeneration requires a conversation.");
  const next = clone(conv);
  next.version = 1;
  if (!Array.isArray(next.generations)) next.generations = [];
  next.machine = next.machine ?? null;
  next.cwd = typeof next.cwd === "string" ? next.cwd : "";
  next.createdAt = next.createdAt || nowIso();

  const oldActive = Number.isInteger(next.activeIndex) ? next.activeIndex : next.generations.length - 1;
  const previous =
    oldActive >= 0 && oldActive < next.generations.length ? normalizeGeneration(next.generations[oldActive], oldActive) : null;
  if (previous) {
    next.generations[oldActive] = previous;
    if (frozenBlocksOfPrev != null) previous.frozenBlocks = sanitizeFrozenBlocks(frozenBlocksOfPrev);
  }

  const startedAt = nowIso();
  const generationId = makeId("gen");
  const generation = {
    id: generationId,
    harness: normalizeHarnessId(harness),
    modelId: modelId ?? null,
    modelLabel: String(modelLabel ?? ""),
    providerID: providerID ?? null,
    effort: effort ?? null,
    terminal: terminal ?? null,
    owned: Boolean(owned),
    sessionRef: sessionRef ?? null,
    startedAt,
    frozenBlocks: [],
    seam: null,
  };
  generation.seam = normalizeSeam(seam, previous, generation, generationId);
  next.generations.push(generation);
  next.activeIndex = next.generations.length - 1;
  next.updatedAt = startedAt;
  return next;
}

/**
 * Unique terminal addresses the chat owns (`owned === true`) across all
 * generations; external (`owned === false`) terminals are excluded.
 * @param {object} conv
 * @returns {string[]}
 */
export function ownedTerminals(conv) {
  const seen = new Set();
  const out = [];
  for (const generation of Array.isArray(conv?.generations) ? conv.generations : []) {
    if (!generation || generation.owned !== true) continue;
    const terminal = generation.terminal;
    if (typeof terminal !== "string" || !terminal || seen.has(terminal)) continue;
    seen.add(terminal);
    out.push(terminal);
  }
  return out;
}

/** Builds the seam block between two generations. */
function seamBlock(previous, generation, index) {
  const source = generation?.seam && typeof generation.seam === "object" ? generation.seam : {};
  return {
    type: "seam",
    id: source.id || `seam-${generation?.id || index}`,
    fromHarness: source.fromHarness ?? previous?.harness ?? "",
    fromModel: source.fromModel ?? modelNameOf(previous),
    toHarness: source.toHarness ?? generation?.harness ?? "",
    toModel: source.toModel ?? modelNameOf(generation),
    fromTerminal: source.fromTerminal ?? previous?.terminal ?? null,
    handoffPath: source.handoffPath ?? "",
    digestPreview: source.digestPreview ?? "",
    at: source.at ?? generation?.startedAt ?? null,
    generationIndex: index,
  };
}

/**
 * Stitches prior generations' frozen blocks, a seam before each generation
 * `>= 1`, and the active generation's live blocks into one chronological
 * feed. Every emitted block is a fresh clone tagged with `generationIndex`;
 * frozen and live inputs are never mutated.
 * @param {object} conv
 * @param {Array<object>} [liveBlocks]
 * @returns {Array<object>}
 */
export function composeConversationBlocks(conv, liveBlocks = []) {
  const generations = Array.isArray(conv?.generations) ? conv.generations : [];
  const live = Array.isArray(liveBlocks) ? liveBlocks : [];
  const rawActive = Number.isInteger(conv?.activeIndex) ? conv.activeIndex : generations.length - 1;
  const active = generations.length === 0 ? -1 : Math.max(0, Math.min(generations.length - 1, rawActive));

  if (active < 0) {
    return live
      .filter((block) => block && typeof block === "object")
      .map((block) => ({ ...clone(block), generationIndex: 0 }));
  }

  const out = [];
  for (let index = 0; index <= active; index++) {
    const generation = generations[index] || {};
    if (index >= 1) out.push(seamBlock(generations[index - 1] || {}, generation, index));
    const source = index < active ? generation.frozenBlocks || [] : live;
    for (const block of source) {
      if (!block || typeof block !== "object") continue;
      out.push({ ...clone(block), generationIndex: index });
    }
  }
  return out;
}

/**
 * Loads one conversation from the store, or null when missing/corrupt.
 * @param {{get: Function, set: Function}} storage
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function loadConversation(storage, id) {
  if (typeof id !== "string" || !id) return null;
  const store = await readStore(storage);
  const found = store.conversations.find((conversation) => conversation.id === id);
  return found ? clone(found) : null;
}

/**
 * Saves (inserts or replaces) a conversation, keeping the 30 most recently
 * saved and storing everything under one key.
 * @param {{get: Function, set: Function}} storage
 * @param {object} conv
 * @returns {Promise<object>}
 */
export async function saveConversation(storage, conv) {
  if (!conv || typeof conv !== "object" || typeof conv.id !== "string" || !conv.id) {
    throw new Error("saveConversation requires a conversation with an id.");
  }
  const store = await readStore(storage);
  const saved = normalizeConversation(conv) || clone(conv);
  saved.version = 1;
  if (!saved.updatedAt) saved.updatedAt = nowIso();
  const existing = store.conversations.findIndex((item) => item.id === saved.id);
  if (existing >= 0) store.conversations.splice(existing, 1);
  store.conversations.push(saved);
  while (store.conversations.length > MAX_CONVERSATIONS) store.conversations.shift();
  await writeStore(storage, store);
  return clone(saved);
}

/**
 * Deletes a conversation by id; resolves true when one was removed.
 * @param {{get: Function, set: Function}} storage
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteConversation(storage, id) {
  if (typeof id !== "string" || !id) return false;
  const store = await readStore(storage);
  const before = store.conversations.length;
  store.conversations = store.conversations.filter((conversation) => conversation.id !== id);
  if (store.conversations.length === before) return false;
  await writeStore(storage, store);
  return true;
}

/**
 * Finds the most recently saved conversation that has a generation on
 * `terminal`, or null.
 * @param {{get: Function, set: Function}} storage
 * @param {string} terminal
 * @returns {Promise<object|null>}
 */
export async function findConversationByTerminal(storage, terminal) {
  if (typeof terminal !== "string" || !terminal) return null;
  const store = await readStore(storage);
  for (let i = store.conversations.length - 1; i >= 0; i--) {
    const conversation = store.conversations[i];
    if ((conversation.generations || []).some((generation) => generation.terminal === terminal)) {
      return clone(conversation);
    }
  }
  return null;
}
