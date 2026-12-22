// Harness-agnostic unified model catalog, per-machine persistent cache and
// last-used selection memory.
//
// Pure ESM: no `herdr` import. `exec` and `storage` (`{ get, set }`) are
// injected so discovery, caching and selection resolution run under plain Node.

import {
  groupAntigravityModels,
  matchesModelQuery,
  parseAntigravityModelsOutput,
  parseClaudeModelsResponse,
  parseCodexModelsResponse,
} from "./transcript-blocks.js";
import { COPILOT_MODEL_DISCOVERY, parseCopilotModelsResponse } from "./copilot-models.js";
import { CODEX_MODEL_DISCOVERY } from "./codex-model-picker.js";
import {
  HARNESSES,
  detectInstalledHarnesses,
  getHarness,
  normalizeHarnessId,
} from "./harness-registry.js";

const CLAUDE_MODEL_DISCOVERY =
  'printf \'{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}\\n\' | claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --bare 2>/dev/null';

const DEFAULT_HARNESS_IDS = HARNESSES.map((harness) => harness.id);
const CACHE_KEY_PREFIX = "agent-chat.modelCatalog.v1";
const SELECTION_KEY_PREFIX = "agent-chat.lastSelection.v1";
const RECENT_KEY_PREFIX = "agent-chat.recentSelections.v1";

/** How many recently used selections the picker keeps per machine. */
export const RECENT_SELECTION_LIMIT = 6;

/** Cache key for one machine; empty/null means local. */
function machineKeyOf(machineKey) {
  const key = String(machineKey ?? "").trim();
  return key && key !== "local" ? key : "local";
}

/**
 * Storage key holding a machine's unified catalog cache.
 * @param {string|null} [machineKey] `on` machine, or local
 * @returns {string}
 */
export function catalogCacheKey(machineKey) {
  return `${CACHE_KEY_PREFIX}.${machineKeyOf(machineKey)}`;
}

/** Storage key holding a machine's last selection. */
function selectionStorageKey(machineKey) {
  return `${SELECTION_KEY_PREFIX}.${machineKeyOf(machineKey)}`;
}

/** Storage key holding a machine's recently used selections. */
function recentStorageKey(machineKey) {
  return `${RECENT_KEY_PREFIX}.${machineKeyOf(machineKey)}`;
}

/** Stable identity of a harness/model/provider selection. */
function selectionIdentity(selection) {
  return `${selection.harness}|${selection.providerID || ""}|${selection.modelId}`;
}

/** Normalizes one persisted recent selection; null when incomplete. */
function normalizeRecentSelection(stored) {
  if (!stored || typeof stored !== "object") return null;
  const harness = normalizeHarnessId(stored.harness);
  const modelId = stored.modelId === undefined || stored.modelId === null ? "" : String(stored.modelId);
  if (!harness || !modelId) return null;
  return {
    harness,
    modelId,
    providerID: stored.providerID ? String(stored.providerID) : null,
    effort: stored.effort ? String(stored.effort) : null,
    usedAt: typeof stored.usedAt === "number" && Number.isFinite(stored.usedAt) ? stored.usedAt : 0,
  };
}

/** Reads a JSON object from a sync or async `{ get }` storage. */
async function readStored(storage, key) {
  if (!storage || typeof storage.get !== "function") return null;
  let value = await storage.get(key);
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (_err) {
      return null;
    }
  }
  return value && typeof value === "object" ? value : null;
}

/** Writes a JSON value to a sync or async `{ set }` storage. */
async function writeStored(storage, key, value) {
  if (storage && typeof storage.set === "function") await storage.set(key, value);
  return value;
}

/** Orders canonical harness ids first, unknown ones alphabetically after them. */
function orderHarnessIds(ids) {
  const set = new Set((ids || []).filter(Boolean));
  return [
    ...HARNESSES.map((harness) => harness.id).filter((id) => set.has(id)),
    ...[...set].filter((id) => !HARNESSES.some((harness) => harness.id === id)).sort(),
  ];
}

/** Builds one normalized catalog entry; returns null when the model id is empty. */
function normalizeCatalogEntry({ harness, id, label, providerID, providerName, efforts, defaultEffort, raw }) {
  const meta = getHarness(harness);
  const harnessId = meta?.id || normalizeHarnessId(harness);
  const cleanId = String(id ?? "").trim();
  if (!harnessId || !cleanId) return null;
  const provider = providerID ? String(providerID) : null;
  const cleanEfforts = [
    ...new Set(
      (Array.isArray(efforts) ? efforts : [])
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
    ),
  ];
  const requestedDefault = defaultEffort ? String(defaultEffort).trim() : null;
  const resolvedDefault = requestedDefault
    ? cleanEfforts.length === 0 || cleanEfforts.includes(requestedDefault)
      ? requestedDefault
      : cleanEfforts[0]
    : null;
  const resolvedLabel = String(label ?? "").trim() || cleanId;
  return {
    key: `${harnessId}:${provider || ""}:${cleanId}`,
    harness: harnessId,
    harnessLabel: meta?.label || harnessId,
    id: cleanId,
    label: resolvedLabel,
    providerID: provider,
    providerName: providerName ? String(providerName) : provider,
    efforts: cleanEfforts,
    defaultEffort: resolvedDefault,
    raw,
  };
}

/** Extracts a concise failure message from an exec result. */
function execFailure(res) {
  if (!res) return "no result";
  return String(res.stderr || res.stdout || "").trim() || `exit ${res.code}`;
}

/** Runs one exec command and returns stdout, throwing on a non-zero exit. */
async function execChecked(exec, command, args, options, label) {
  const res = await exec(command, args, options);
  if (!res || res.code !== 0) throw new Error(`${label} failed: ${execFailure(res)}`);
  return String(res.stdout ?? "");
}

/**
 * Discovers live models for one harness on `{ on }` and normalizes them.
 * Failures (missing binary, timeout, malformed output, no models) are
 * returned as `{ ok: false, error, models: [] }` instead of throwing, so one
 * broken harness never blocks the rest of the catalog.
 * @param {string} harness harness id or alias
 * @param {object} options
 * @param {(command: string, args: string[], options: { on: string|null, timeout?: number }) => Promise<{ code: number, stdout: string, stderr?: string }>} options.exec
 * @param {string|null} [options.on]
 * @returns {Promise<{ ok: boolean, error?: string, models: Array<object> }>}
 */
export async function discoverHarnessModels(harness, { exec, on = null } = {}) {
  const meta = getHarness(harness);
  if (!meta) return { ok: false, error: `Unknown harness: ${harness}`, models: [] };
  try {
    let models = [];
    if (meta.id === "claude-code") {
      const stdout = await execChecked(
        exec,
        "sh",
        ["-lc", CLAUDE_MODEL_DISCOVERY],
        { on },
        "Claude model discovery"
      );
      models = parseClaudeModelsResponse(stdout).map((model) =>
        normalizeCatalogEntry({
          harness: "claude-code",
          id: model.id,
          label: model.label,
          efforts: model.efforts,
          defaultEffort: null,
          raw: model,
        })
      );
    } else if (meta.id === "codex") {
      const stdout = await execChecked(
        exec,
        "sh",
        ["-lc", CODEX_MODEL_DISCOVERY],
        { on, timeout: 10_000 },
        "Codex model discovery"
      );
      models = parseCodexModelsResponse(stdout).map((model) =>
        normalizeCatalogEntry({
          harness: "codex",
          id: model.slug,
          label: model.display_name || model.slug,
          efforts: (model.supported_reasoning_levels || []).map((level) => level?.effort),
          defaultEffort: model.default_reasoning_level || null,
          raw: model,
        })
      );
    } else if (meta.id === "copilot") {
      const stdout = await execChecked(
        exec,
        "sh",
        ["-lc", COPILOT_MODEL_DISCOVERY],
        { on, timeout: 15_000 },
        "Copilot model discovery"
      );
      models = parseCopilotModelsResponse(stdout).map((model) =>
        normalizeCatalogEntry({
          harness: "copilot",
          id: model.id,
          label: model.label,
          efforts: model.efforts,
          defaultEffort: model.defaultEffort || null,
          raw: model,
        })
      );
    } else if (meta.id === "antigravity") {
      const stdout = await execChecked(
        exec,
        "sh",
        ["-lc", "agy models 2>/dev/null"],
        { on },
        "Antigravity model discovery"
      );
      const parsed = parseAntigravityModelsOutput(stdout);
      models = groupAntigravityModels(parsed).map((family) =>
        normalizeCatalogEntry({
          harness: "antigravity",
          id: family.id,
          label: family.label,
          efforts: family.efforts,
          defaultEffort: null,
          raw: family,
        })
      );
    } else if (meta.id === "opencode") {
      const [catalogueSettled, providerSettled] = await Promise.allSettled([
        exec("opencode", ["api", "GET", "/api/model"], { on }),
        exec("opencode", ["api", "GET", "/api/provider"], { on }),
      ]);
      if (catalogueSettled.status === "rejected") throw catalogueSettled.reason;
      const catalogueRes = catalogueSettled.value;
      if (!catalogueRes || catalogueRes.code !== 0) {
        throw new Error(`OpenCode model discovery failed: ${execFailure(catalogueRes)}`);
      }
      const catalogue = JSON.parse(String(catalogueRes.stdout || ""));
      const rawModels = Array.isArray(catalogue?.data) ? catalogue.data : [];
      const providers = {};
      if (providerSettled.status === "fulfilled" && providerSettled.value?.code === 0) {
        try {
          const providerList = JSON.parse(String(providerSettled.value.stdout || ""));
          for (const provider of Array.isArray(providerList?.data) ? providerList.data : []) {
            if (provider?.id) providers[provider.id] = provider.name || provider.id;
          }
        } catch (_err) {
          // Provider names are cosmetic; model ids still resolve.
        }
      }
      models = rawModels
        .filter((model) => !model?.type || model.type === "chat")
        .map((model) => {
          const id = String(model?.modelID || model?.id || "").trim();
          if (!id) return null;
          const providerID = model?.providerID || null;
          const variantIds = [
            ...new Set(
              (Array.isArray(model?.variants) ? model.variants : [])
                .map((variant) => (typeof variant === "string" ? variant : variant?.id))
                .filter(Boolean)
                .map(String)
            ),
          ];
          const efforts = variantIds.length
            ? ["default", ...variantIds.filter((variant) => variant !== "default")]
            : [];
          return normalizeCatalogEntry({
            harness: "opencode",
            id,
            label: model?.name || id,
            providerID,
            providerName: providerID ? providers[providerID] || providerID : null,
            efforts,
            defaultEffort: variantIds.length ? "default" : null,
            raw: model,
          });
        });
    } else {
      return { ok: false, error: `Unsupported harness: ${meta.id}`, models: [] };
    }
    models = models.filter(Boolean);
    if (models.length === 0) {
      return { ok: false, error: `${meta.label} returned no models`, models: [] };
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), models: [] };
  }
}

/** Normalizes persisted or fresh catalog data into the public cache shape. */
function normalizeCache(stored) {
  if (!stored || typeof stored !== "object") {
    return { updatedAt: null, installed: [], byHarness: {}, entries: [] };
  }
  const installed = orderHarnessIds(
    Array.isArray(stored.installed) ? stored.installed.map((id) => normalizeHarnessId(id)) : []
  );
  const source =
    stored.byHarness && typeof stored.byHarness === "object" && !Array.isArray(stored.byHarness)
      ? stored.byHarness
      : {};
  const grouped = {};
  for (const [rawHarness, list] of Object.entries(source)) {
    const harness = normalizeHarnessId(rawHarness);
    if (!harness || !Array.isArray(list)) continue;
    grouped[harness] = list.filter((entry) => entry && typeof entry === "object");
  }
  const byHarness = {};
  const entries = [];
  for (const harness of orderHarnessIds(Object.keys(grouped))) {
    byHarness[harness] = grouped[harness];
    entries.push(...grouped[harness]);
  }
  return {
    updatedAt:
      typeof stored.updatedAt === "number" && Number.isFinite(stored.updatedAt) ? stored.updatedAt : null,
    installed,
    byHarness,
    entries,
  };
}

/**
 * Reads a machine's cached catalog immediately (empty shape when uncached).
 * @param {{ get: (key: string) => any }} storage
 * @param {string|null} [machineKey]
 * @returns {Promise<{ updatedAt: number|null, installed: string[], byHarness: Record<string, Array<object>>, entries: Array<object> }>}
 */
export async function readCatalogCache(storage, machineKey) {
  return normalizeCache(await readStored(storage, catalogCacheKey(machineKey)));
}

/**
 * Persists a machine's catalog cache.
 * @param {{ set: (key: string, value: any) => any }} storage
 * @param {string|null} [machineKey]
 * @param {{ updatedAt?: number|null, installed?: string[], byHarness?: Record<string, Array<object>> }} data
 * @returns {Promise<{ updatedAt: number|null, installed: string[], byHarness: Record<string, Array<object>>, entries: Array<object> }>}
 */
export async function writeCatalogCache(storage, machineKey, data) {
  const cache = normalizeCache({
    updatedAt: typeof data?.updatedAt === "number" && Number.isFinite(data.updatedAt) ? data.updatedAt : Date.now(),
    installed: data?.installed || [],
    byHarness: data?.byHarness || {},
  });
  await writeStored(storage, catalogCacheKey(machineKey), {
    updatedAt: cache.updatedAt,
    installed: cache.installed,
    byHarness: cache.byHarness,
  });
  return cache;
}

/**
 * Runs harness detection and per-harness discovery in parallel, merges fresh
 * results into the machine's cached catalog and persists them.
 *
 * A harness whose refresh fails keeps its last-known cached models as long as
 * it is still installed; uninstalled harnesses are dropped. If detection
 * itself fails the previous cache is returned untouched.
 * @param {object} options
 * @param {{ get: Function, set: Function }} options.storage
 * @param {Function} options.exec
 * @param {string|null} [options.on]
 * @param {string[]|null} [options.harnesses] subset of harness ids to refresh
 * @returns {Promise<{ updatedAt: number|null, installed: string[], byHarness: Record<string, Array<object>>, entries: Array<object>, error?: string }>}
 */
export async function refreshCatalog({ storage, exec, on = null, harnesses = null } = {}) {
  const machineKey = on || "local";
  const previous = await readCatalogCache(storage, machineKey);
  const selected = (
    Array.isArray(harnesses) && harnesses.length > 0
      ? harnesses.map((harness) => normalizeHarnessId(harness))
      : DEFAULT_HARNESS_IDS
  ).filter((id, index, all) => id && all.indexOf(id) === index);

  let detection;
  let discoveries;
  try {
    const [detected, results] = await Promise.all([
      detectInstalledHarnesses({ exec, on }),
      Promise.all(selected.map((harness) => discoverHarnessModels(harness, { exec, on }))),
    ]);
    detection = detected;
    discoveries = results;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...previous, error: message };
  }

  const installed = orderHarnessIds(detection.installed || []);
  const previousByHarness = previous.byHarness || {};
  const byHarness = {};
  for (const harness of installed) {
    const index = selected.indexOf(harness);
    if (index === -1) {
      // Installed but outside this refresh's subset: keep last-known models.
      byHarness[harness] = Array.isArray(previousByHarness[harness]) ? previousByHarness[harness] : [];
      continue;
    }
    const result = discoveries[index];
    if (result?.ok && Array.isArray(result.models) && result.models.length > 0) {
      byHarness[harness] = result.models;
    } else if (Array.isArray(previousByHarness[harness])) {
      byHarness[harness] = previousByHarness[harness];
    } else {
      byHarness[harness] = [];
    }
  }

  return await writeCatalogCache(storage, machineKey, {
    updatedAt: Date.now(),
    installed,
    byHarness,
  });
}

/**
 * Filters and groups catalog entries for the model picker: active harness
 * first, then canonical harness order. Filters with {@link matchesModelQuery}
 * over model label/id, harness label/id and provider name/id.
 * @param {Array<object>} entries normalized catalog entries
 * @param {{ activeHarness?: string|null, query?: string }} [options]
 * @returns {Array<{ harness: string, label: string, icon: string|null, active: boolean, entries: Array<object> }>}
 */
export function groupCatalogForPicker(entries, { activeHarness = null, query = "" } = {}) {
  const active = activeHarness ? normalizeHarnessId(activeHarness) : "";
  const grouped = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object") continue;
    if (
      !matchesModelQuery(query, [
        entry.label,
        entry.id,
        entry.raw?.resolvedModel,
        entry.harnessLabel,
        entry.harness,
        entry.providerName,
        entry.providerID,
      ])
    ) {
      continue;
    }
    const harness = normalizeHarnessId(entry.harness) || entry.harness || "unknown";
    if (!grouped.has(harness)) grouped.set(harness, []);
    grouped.get(harness).push(entry);
  }
  const order = orderHarnessIds([...grouped.keys()]);
  const ordered = active && grouped.has(active) ? [active, ...order.filter((id) => id !== active)] : order;
  return ordered.map((harness) => {
    const meta = getHarness(harness);
    const list = grouped.get(harness);
    return {
      harness,
      label: meta?.label || list[0]?.harnessLabel || harness,
      icon: meta?.icon || null,
      active: Boolean(active && active === harness),
      entries: list,
    };
  });
}

/**
 * Reads the last-used `{ harness, modelId, providerID, effort }` for a machine.
 * @param {{ get: Function }} storage
 * @param {string|null} [machineKey]
 * @returns {Promise<{ harness: string, modelId: string, providerID: string|null, effort: string|null } | null>}
 */
export async function readLastSelection(storage, machineKey) {
  const stored = await readStored(storage, selectionStorageKey(machineKey));
  if (!stored) return null;
  const harness = normalizeHarnessId(stored.harness);
  const modelId = stored.modelId === undefined || stored.modelId === null ? "" : String(stored.modelId);
  if (!harness || !modelId) return null;
  return {
    harness,
    modelId,
    providerID: stored.providerID ? String(stored.providerID) : null,
    effort: stored.effort ? String(stored.effort) : null,
  };
}

/**
 * Persists the last-used `{ harness, modelId, providerID, effort }` per machine.
 * @param {{ set: Function }} storage
 * @param {string|null} [machineKey]
 * @param {{ harness: string, modelId: string, providerID?: string|null, effort?: string|null }} selection
 * @returns {Promise<{ harness: string, modelId: string, providerID: string|null, effort: string|null }>}
 */
export async function writeLastSelection(storage, machineKey, selection) {
  const harness = normalizeHarnessId(selection?.harness);
  const modelId =
    selection?.modelId === undefined || selection?.modelId === null ? "" : String(selection.modelId);
  if (!harness || !modelId) {
    throw new Error("A harness and model id are required to remember a selection.");
  }
  const payload = {
    harness,
    modelId,
    providerID: selection.providerID ? String(selection.providerID) : null,
    effort: selection.effort ? String(selection.effort) : null,
  };
  await writeStored(storage, selectionStorageKey(machineKey), payload);
  await rememberRecentSelection(storage, machineKey, payload);
  return payload;
}

/**
 * Reads a machine's recently used selections, newest first. An upgraded
 * machine that has only a last selection seeds the list with it.
 * @param {{ get: Function }} storage
 * @param {string|null} [machineKey]
 * @returns {Promise<Array<{ harness: string, modelId: string, providerID: string|null, effort: string|null, usedAt: number }>>}
 */
export async function readRecentSelections(storage, machineKey) {
  const stored = await readStored(storage, recentStorageKey(machineKey));
  const rawList = Array.isArray(stored?.selections) ? stored.selections : [];
  const seen = new Set();
  const recent = [];
  for (const item of rawList) {
    const selection = normalizeRecentSelection(item);
    if (!selection) continue;
    const identity = selectionIdentity(selection);
    if (seen.has(identity)) continue;
    seen.add(identity);
    recent.push(selection);
  }
  if (recent.length === 0) {
    const last = await readLastSelection(storage, machineKey);
    if (last) recent.push({ ...last, usedAt: 0 });
  }
  return recent.slice(0, RECENT_SELECTION_LIMIT);
}

/**
 * Moves a used selection to the front of a machine's recent list, replacing
 * an earlier use of the same harness/model/provider and keeping the newest
 * {@link RECENT_SELECTION_LIMIT} entries.
 * @param {{ get: Function, set: Function }} storage
 * @param {string|null} [machineKey]
 * @param {{ harness: string, modelId: string, providerID?: string|null, effort?: string|null }} selection
 * @returns {Promise<Array<{ harness: string, modelId: string, providerID: string|null, effort: string|null, usedAt: number }>>}
 */
export async function rememberRecentSelection(storage, machineKey, selection) {
  const record = normalizeRecentSelection({
    harness: selection?.harness,
    modelId: selection?.modelId,
    providerID: selection?.providerID,
    effort: selection?.effort,
    usedAt: Date.now(),
  });
  if (!record) return readRecentSelections(storage, machineKey);
  const existing = await readRecentSelections(storage, machineKey);
  const identity = selectionIdentity(record);
  const next = [record, ...existing.filter((item) => selectionIdentity(item) !== identity)].slice(
    0,
    RECENT_SELECTION_LIMIT
  );
  await writeStored(storage, recentStorageKey(machineKey), { selections: next });
  return next;
}

/**
 * Maps recent selections to current catalog entries, newest first. Entries
 * no longer in the catalog (retired model, uninstalled harness) are skipped;
 * each result carries the effort last used when the model still supports it.
 * @param {Array<object>} entries normalized catalog entries
 * @param {Array<object>} recent recent selections, newest first
 * @returns {Array<{ entry: object, effort: string|null }>}
 */
export function recentCatalogEntries(entries, recent) {
  const byIdentity = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object" || String(entry.id ?? "") === "") continue;
    const harness = normalizeHarnessId(entry.harness);
    if (!harness) continue;
    const identity = selectionIdentity({
      harness,
      providerID: entry.providerID ? String(entry.providerID) : null,
      modelId: String(entry.id),
    });
    if (!byIdentity.has(identity)) byIdentity.set(identity, entry);
  }
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(recent) ? recent : []) {
    const selection = normalizeRecentSelection(raw);
    if (!selection) continue;
    const identity = selectionIdentity(selection);
    if (seen.has(identity)) continue;
    const entry = byIdentity.get(identity);
    if (!entry) continue;
    seen.add(identity);
    const efforts = Array.isArray(entry.efforts) ? entry.efforts : [];
    const wanted = selection.effort ? selection.effort.toLowerCase() : "";
    const effort = wanted
      ? efforts.find((id) => String(id).toLowerCase() === wanted) ?? null
      : null;
    out.push({ entry, effort: effort ? String(effort) : null });
  }
  return out;
}

/** Accepts a catalog as cache object or plain entries array. */
function catalogEntries(catalog) {
  if (Array.isArray(catalog)) return catalog;
  if (Array.isArray(catalog?.entries)) return catalog.entries;
  if (catalog?.byHarness && typeof catalog.byHarness === "object") {
    return orderHarnessIds(Object.keys(catalog.byHarness)).flatMap((harness) =>
      Array.isArray(catalog.byHarness[harness]) ? catalog.byHarness[harness] : []
    );
  }
  return [];
}

/**
 * Resolves the initial model/effort selection for a new conversation: the
 * machine's last-saved selection when that model is still present (and its
 * harness installed), otherwise the first available catalog entry, or null
 * when the catalog is empty.
 * @param {object} options
 * @param {{ get: Function }} options.storage
 * @param {string|null} [options.machineKey]
 * @param {object|Array<object>} options.catalog cache object or entries array
 * @returns {Promise<{ harness: string, modelId: string, providerID: string|null, effort: string|null } | null>}
 */
export async function resolveInitialSelection({ storage, machineKey, catalog } = {}) {
  const entries = catalogEntries(catalog).filter(
    (entry) => entry && typeof entry === "object" && String(entry.id ?? "") !== ""
  );
  const installed =
    !Array.isArray(catalog) && catalog && Array.isArray(catalog.installed)
      ? new Set(catalog.installed.map((id) => normalizeHarnessId(id)))
      : null;
  const saved = storage ? await readLastSelection(storage, machineKey) : null;
  if (saved && (!installed || installed.has(saved.harness))) {
    const match = entries.find(
      (entry) =>
        normalizeHarnessId(entry.harness) === saved.harness &&
        String(entry.id) === saved.modelId &&
        (entry.providerID || null) === (saved.providerID || null)
    );
    if (match) {
      const efforts = Array.isArray(match.efforts) ? match.efforts : [];
      let effort = saved.effort;
      if (efforts.length === 0) {
        effort = null;
      } else if (!effort || !efforts.includes(effort)) {
        effort = efforts.includes(match.defaultEffort) ? match.defaultEffort : efforts[0];
      }
      return {
        harness: normalizeHarnessId(match.harness) || match.harness,
        modelId: String(match.id),
        providerID: match.providerID || null,
        effort: effort || null,
      };
    }
  }
  const first = entries[0];
  if (!first) return null;
  const efforts = Array.isArray(first.efforts) ? first.efforts : [];
  const effort =
    first.defaultEffort && (efforts.length === 0 || efforts.includes(first.defaultEffort))
      ? first.defaultEffort
      : efforts[0] ?? null;
  return {
    harness: normalizeHarnessId(first.harness) || first.harness,
    modelId: String(first.id),
    providerID: first.providerID || null,
    effort: effort || null,
  };
}
