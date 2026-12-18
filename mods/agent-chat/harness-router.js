// Harness routing and conversation lifecycle controller.
//
// Pure/injectable ESM: no `herdr` import. Main wires host calls (`exec`, `run`,
// storage, timers and UI hooks) so the transition state machine is exercised by
// plain Node tests.

import {
  buildHcRunArgs,
  buildLaunchSpec,
  getHarness,
  normalizeHarnessId,
  parseHcRunOutput,
} from "./harness-registry.js";
import { readLastSelection, writeLastSelection } from "./unified-catalog.js";
import {
  buildPortableDigest,
  wrapHandoffPrompt,
  writeHandoffArtifact,
  unwrapHandoffPrompt,
} from "./portable-handoff.js";
import {
  appendGeneration,
  createConversation,
  deleteConversation,
  ownedTerminals,
  promoteTerminalConversation,
  saveConversation,
} from "./conversation-store.js";
import { agentReference } from "./agent-reference.js";

const DEFAULT_BOOT_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_POLL_MS = 250;
const DEFAULT_BLOCKED_PEEK_DELAY_MS = 3_000;

/** Human label for a harness id/alias. */
export function formatHarnessLabel(harness) {
  const meta = getHarness(harness);
  return meta?.label || String(harness || "Agent");
}

/** The active generation of a conversation, or null. */
export function activeGeneration(conversation) {
  const generations = Array.isArray(conversation?.generations) ? conversation.generations : [];
  if (generations.length === 0) return null;
  const raw = Number.isInteger(conversation?.activeIndex) ? conversation.activeIndex : generations.length - 1;
  const index = Math.max(0, Math.min(generations.length - 1, raw));
  return generations[index] || null;
}

/**
 * Maps a normalized catalog entry to the selection shape shared by the picker,
 * router, last-selection store and conversation generations.
 */
export function selectionFromEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const harness = normalizeHarnessId(entry.harness);
  if (!harness) return null;
  const meta = getHarness(harness);
  const id = String(entry.id ?? "").trim();
  if (!id) return null;
  const efforts = Array.isArray(entry.efforts) ? entry.efforts.filter(Boolean).map(String) : [];
  const effort =
    entry.defaultEffort && (efforts.length === 0 || efforts.includes(entry.defaultEffort))
      ? entry.defaultEffort
      : efforts[0] ?? null;
  return {
    harness,
    modelId: id,
    modelLabel: String(entry.label || id),
    providerID: entry.providerID ? String(entry.providerID) : null,
    providerName: entry.providerName ? String(entry.providerName) : entry.providerID ? String(entry.providerID) : null,
    harnessLabel: meta?.label || String(entry.harnessLabel || harness),
    effort,
  };
}

/** Whether a queued cross-harness switch may run once the current harness settles. */
export function pendingSwitchReady(status) {
  return ["idle", "done", "error"].includes(String(status || "").toLowerCase());
}

/** Builds the pending-switch record kept while a busy harness finishes. */
export function createPendingSwitch({ target, prompt, attachments = null, contextSuffix = "" } = {}) {
  return { target, prompt, attachments, contextSuffix };
}

/** Drops a queued switch (Cancel); returns null so callers can assign it in one step. */
export function cancelPendingSwitch() {
  return null;
}

function normalizedModelId(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function normalizedProviderId(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function normalizedEffort(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  return !clean || clean === "default" ? "" : clean;
}

/** Pure decision: spawn, native switch, queued handoff, or immediate handoff. */
export function planPromptRoute({
  conversation = null,
  terminal = null,
  selection = null,
  currentHarness = null,
  currentStatus = "idle",
  current = null,
  skipBusyWait = false,
} = {}) {
  if (!selection || !normalizeHarnessId(selection.harness)) {
    throw new Error("A target harness is required.");
  }
  const targetHarness = normalizeHarnessId(selection.harness);
  if (!terminal) return { kind: "spawn", toHarness: targetHarness };

  const generation = activeGeneration(conversation);
  const fromHarness = normalizeHarnessId(
    currentHarness || generation?.harness || current?.harness || ""
  );
  const meta = getHarness(fromHarness);
  const sameHarness = Boolean(fromHarness) && fromHarness === targetHarness;
  if (sameHarness && meta?.supportsRuntimeSwitch === true) {
    const currentModelId = normalizedModelId(current?.modelId ?? generation?.modelId ?? null);
    const currentProviderID = normalizedProviderId(current?.providerID ?? generation?.providerID ?? null);
    const currentEffort = normalizedEffort(current?.effort ?? generation?.effort ?? null);
    const changed =
      currentModelId !== normalizedModelId(selection.modelId) ||
      currentProviderID !== normalizedProviderId(selection.providerID) ||
      currentEffort !== normalizedEffort(selection.effort);
    return { kind: "native", fromHarness, toHarness: targetHarness, changed };
  }

  const busy = ["working", "blocked"].includes(String(currentStatus || "").toLowerCase());
  if (busy && !skipBusyWait) {
    return {
      kind: "queued",
      fromHarness,
      toHarness: targetHarness,
      message: `Waiting for ${formatHarnessLabel(fromHarness)} to finish before switching to ${formatHarnessLabel(targetHarness)}…`,
    };
  }
  return { kind: "handoff", fromHarness, toHarness: targetHarness };
}

function execFailure(res, fallback) {
  const detail = [res?.stderr, res?.stdout]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
  return detail || fallback;
}

function parseJsonText(stdout, what) {
  try {
    return JSON.parse(String(stdout || "").trim());
  } catch (err) {
    throw new Error(`Could not parse ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function statusWordOf(info) {
  const status = info?.status;
  if (typeof status === "string") return status.trim().toLowerCase();
  if (status && typeof status === "object") {
    const word = status.state ?? status.word ?? status.status;
    if (typeof word === "string") return word.trim().toLowerCase();
  }
  return "";
}

/**
 * Creates an OpenCode session over its local/remote API so its model can be
 * selected before the TUI starts.
 */
export async function createOpenCodeSession({ exec, on = null, model, cwd = "" } = {}) {
  if (!exec) throw new Error("createOpenCodeSession requires an exec function.");
  if (!model?.id) throw new Error("An OpenCode model is required.");
  const payload = {
    model: {
      id: model.id,
      providerID: model.providerID || null,
      variant: model.variant || "default",
    },
  };
  if (cwd) payload.location = { directory: cwd };
  const res = await exec(
    "opencode",
    ["api", "--data", JSON.stringify(payload), "POST", "/api/session"],
    { on }
  );
  if (!res || res.code !== 0) {
    throw new Error(execFailure(res, "Could not create OpenCode session."));
  }
  const parsed = parseJsonText(res.stdout, "OpenCode session output");
  const id = parsed?.data?.id ?? parsed?.id ?? parsed?.session?.id ?? "";
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("OpenCode did not create a session.");
  }
  return id.trim();
}

/**
 * Ends and removes one background terminal; errors are ignored because the
 * terminal may already be gone.
 */
export async function removeTerminal({ exec, address } = {}) {
  if (!exec || !address) return false;
  try {
    await exec("hc", ["kill", address]);
  } catch (_err) {}
  try {
    await exec("hc", ["rm", address]);
  } catch (_err) {}
  return true;
}

/**
 * Cleans up only the terminals the chat owns (`owned === true`). External
 * terminals (`owned: false`) are never touched.
 */
export async function closeOwnedTerminals({ exec, conversation } = {}) {
  const addresses = ownedTerminals(conversation);
  for (const address of addresses) {
    await removeTerminal({ exec, address });
  }
  return addresses;
}

async function waitForTerminalReady({
  exec,
  run,
  address,
  onBlocked = () => {},
  wait,
  now,
  timeoutMs,
  pollMs,
  blockedPeekDelayMs = DEFAULT_BLOCKED_PEEK_DELAY_MS,
} = {}) {
  let peeked = false;
  let blockedSince = null;
  const deadline = now() + timeoutMs;
  for (;;) {
    const res = await exec("hc", ["get", address, "--json"]);
    if (!res || res.code !== 0) {
      throw new Error(execFailure(res, `Terminal ${address} disappeared during boot.`));
    }
    const info = parseJsonText(res.stdout, "hc get output");
    if (info?.state && info.state !== "live") {
      throw new Error(`Terminal ${address} stopped during boot (${info.state}).`);
    }
    const state = statusWordOf(info);
    if (state === "blocked") {
      const t = now();
      if (blockedSince === null) blockedSince = t;
      if (!peeked && t - blockedSince >= blockedPeekDelayMs) {
        peeked = true;
        try {
          await run("terminal.peek", { terminal: address });
        } catch (_err) {}
      }
      if (peeked) {
        await onBlocked({ address, info, peeked: true });
      }
    } else {
      blockedSince = null;
    }
    if (state === "idle" || state === "done") {
      return { state, info };
    }
    if (now() >= deadline) {
      throw new Error(`Timed out waiting for the new harness to become ready.`);
    }
    await wait(pollMs);
  }
}

/**
 * Spawns one background harness terminal, pre-creating an OpenCode session when
 * needed, waits until it reports idle/done, peeks once if boot is blocked, and
 * removes the terminal again on failure or timeout.
 */
export async function spawnHarness({
  exec,
  run = () => null,
  selection = null,
  cwd = "",
  on = null,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
  pollMs = DEFAULT_BOOT_POLL_MS,
  blockedPeekDelayMs = DEFAULT_BLOCKED_PEEK_DELAY_MS,
  onStatus = () => {},
  onBlocked = () => {},
} = {}) {
  if (!exec) throw new Error("spawnHarness requires an exec function.");
  const harness = normalizeHarnessId(selection?.harness);
  const meta = getHarness(harness);
  if (!meta) throw new Error(`Unsupported harness: ${selection?.harness ?? ""}`);

  const modelId = selection?.modelId ?? null;
  const providerID = selection?.providerID ?? null;
  const effort = selection?.effort ?? null;
  let sessionRef = selection?.sessionRef || null;
  let spec = buildLaunchSpec({ harness, modelId, providerID, effort, sessionId: sessionRef });
  if (spec.needsSessionPrecreate) {
    sessionRef = await createOpenCodeSession({ exec, on, model: spec.precreateModel, cwd });
    spec = buildLaunchSpec({ harness, modelId, providerID, effort, sessionId: sessionRef });
  }

  onStatus({ phase: "spawning", harness, label: meta.label });
  const args = buildHcRunArgs({ argv: spec.argv, cwd, on });
  const res = await exec("hc", args);
  if (!res || res.code !== 0) {
    throw new Error(execFailure(res, `Could not start ${meta.label}.`));
  }
  const parsed = parseHcRunOutput(res.stdout);
  const address = parsed.address;
  onStatus({ phase: "booting", harness, label: meta.label, address });

  try {
    const ready = await waitForTerminalReady({
      exec,
      run,
      address,
      onBlocked,
      wait,
      now,
      timeoutMs,
      pollMs,
      blockedPeekDelayMs,
    });
    return {
      address,
      status: ready.state,
      sessionRef,
      spec,
      harness,
      label: meta.label,
      info: ready.info,
    };
  } catch (err) {
    await removeTerminal({ exec, address });
    throw err;
  }
}

function digestPreview(digest, max = 180) {
  const text = String(digest || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Builds the deterministic digest + artifact + wrapped prompt for a cross-harness
 * handoff. The artifact write uses the conversation machine's `{ on }`.
 */
export async function buildHandoffPackage({
  exec,
  on = null,
  blocks = [],
  fromLabel = "",
  toLabel = "",
  previousRef = "",
  prompt = "",
  maxChars,
} = {}) {
  const digestOptions = {
    blocks: Array.isArray(blocks) ? blocks : [],
    previousRef,
    fromLabel,
    toLabel,
  };
  if (Number.isFinite(Number(maxChars))) digestOptions.maxChars = Number(maxChars);
  const built = buildPortableDigest(digestOptions);
  const artifact = await writeHandoffArtifact({
    exec,
    on,
    fullTranscript: built.fullTranscript,
    digest: built.digest,
  });
  const wrappedPrompt = wrapHandoffPrompt({
    userPrompt: prompt,
    digest: built.digest,
    previousRef,
    handoffPath: artifact.path,
    fromLabel,
    toLabel,
  });
  return {
    digest: built.digest,
    fullTranscript: built.fullTranscript,
    stats: built.stats,
    handoffPath: artifact.path,
    wrappedPrompt,
    digestPreview: digestPreview(built.digest),
  };
}

function mergeCurrent(conversation, current) {
  const generation = activeGeneration(conversation) || {};
  const pick = (key, fallback = null) =>
    current && current[key] !== undefined && current[key] !== null ? current[key] : generation[key] ?? fallback;
  return {
    ...generation,
    harness: current?.harness || generation.harness || "",
    modelId: pick("modelId"),
    modelLabel: pick("modelLabel", ""),
    providerID: pick("providerID"),
    effort: pick("effort"),
    sessionRef: pick("sessionRef"),
    terminal: pick("terminal"),
  };
}

/**
 * Executes one prompt's routing transition with injectable host operations.
 * Never mutates the input conversation or terminal; returns the new state (or
 * a failure/queued outcome the UI applies).
 */
export async function routePrompt({
  conversation = null,
  terminal = null,
  selection = null,
  prompt = "",
  currentHarness = null,
  currentStatus = "idle",
  current = null,
  blocks = null,
  frozenBlocks = null,
  previousRef = "",
  fromLabel = "",
  toLabel = "",
  cwd = "",
  machine = null,
  attachments = null,
  contextSuffix = "",
  handoffMaxChars,
  exec,
  run = () => null,
  storage = null,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
  pollMs = DEFAULT_BOOT_POLL_MS,
  blockedPeekDelayMs = DEFAULT_BLOCKED_PEEK_DELAY_MS,
  skipBusyWait = false,
  applyNativeSwitch = null,
  deliver = null,
  onStatus = () => {},
  onBlocked = () => {},
  onFallback = null,
} = {}) {
  if (!exec) throw new Error("routePrompt requires an exec function.");
  const meta = getHarness(selection?.harness);
  if (!meta) throw new Error(`Unsupported harness: ${selection?.harness ?? ""}`);
  const targetHarness = meta.id;
  const navSelection = {
    harness: targetHarness,
    modelId: selection.modelId ?? null,
    modelLabel: String(selection.modelLabel || selection.label || selection.modelId || ""),
    providerID: selection.providerID ?? null,
    providerName: selection.providerName || selection.providerID || null,
    harnessLabel: meta.label,
    effort: selection.effort ?? null,
  };

  const route = planPromptRoute({
    conversation,
    terminal,
    selection: navSelection,
    currentHarness,
    currentStatus,
    current,
    skipBusyWait,
  });

  if (route.kind === "queued") {
    return {
      action: "queued",
      route,
      message: route.message,
      pendingSwitch: createPendingSwitch({
        target: selection,
        prompt,
        attachments,
        contextSuffix,
      }),
      selection: navSelection,
    };
  }

  if (route.kind === "native") {
    let nextConversation = conversation;
    if (route.changed) {
      if (applyNativeSwitch) {
        await applyNativeSwitch({
          harness: targetHarness,
          selection: navSelection,
          previous: activeGeneration(conversation) || current || null,
        });
      }
      const remembered = {
        ...navSelection,
        modelId: navSelection.modelId ?? current?.modelId ?? activeGeneration(conversation)?.modelId ?? null,
      };
      if (storage && remembered.modelId) {
        await writeLastSelection(storage, machine ?? null, remembered);
      }
      if (conversation && Array.isArray(conversation.generations) && conversation.generations.length > 0) {
        nextConversation = JSON.parse(JSON.stringify(conversation));
        const generation = activeGeneration(nextConversation);
        if (generation) {
          generation.harness = targetHarness;
          generation.modelId = remembered.modelId;
          generation.modelLabel = navSelection.modelLabel || generation.modelId || "";
          generation.providerID = navSelection.providerID;
          generation.effort = navSelection.effort;
        }
        nextConversation.updatedAt = new Date().toISOString();
        if (storage) await saveConversation(storage, nextConversation);
      }
    }
    if (deliver) {
      await deliver({
        terminal,
        prompt,
        cleanPrompt: prompt,
        mode: "native",
        conversation: nextConversation,
        selection: navSelection,
      });
    }
    return {
      action: "native",
      changed: route.changed,
      conversation: nextConversation,
      terminal,
      prompt,
      cleanPrompt: prompt,
      selection: navSelection,
    };
  }

  const originalConversation = conversation;
  let workingConversation = conversation;
  let spawned = null;
  let savedConversationId = null;
  let previousSelection = null;

  try {
    const fromInfo = mergeCurrent(workingConversation, current);

    if (route.kind === "handoff") {
      const sourceHarness =
        route.fromHarness || normalizeHarnessId(fromInfo.harness) || "";
      if (!workingConversation) {
        workingConversation = promoteTerminalConversation({
          terminal,
          harness: sourceHarness,
          modelId: fromInfo.modelId,
          modelLabel: fromInfo.modelLabel || "",
          providerID: fromInfo.providerID,
          effort: fromInfo.effort,
          machine: machine ?? null,
          cwd,
          owned: false,
          sessionRef: fromInfo.sessionRef,
        });
      } else if (!Array.isArray(workingConversation.generations) || workingConversation.generations.length === 0) {
        workingConversation = promoteTerminalConversation({
          id: workingConversation.id,
          terminal,
          harness: sourceHarness,
          modelId: fromInfo.modelId,
          modelLabel: fromInfo.modelLabel || "",
          providerID: fromInfo.providerID,
          effort: fromInfo.effort,
          machine: workingConversation.machine ?? machine ?? null,
          cwd: workingConversation.cwd || cwd,
          owned: false,
          sessionRef: fromInfo.sessionRef,
        });
      }

      const previousGen = activeGeneration(workingConversation) || fromInfo || {};
      const effectiveFromHarness =
        route.fromHarness || normalizeHarnessId(previousGen.harness) || sourceHarness;
      const fromLabelText = fromLabel || formatHarnessLabel(effectiveFromHarness);
      const toLabelText = toLabel || meta.label;
      const fromModel = fromInfo.modelLabel || previousGen.modelLabel || previousGen.modelId || "";
      const toModel = navSelection.modelLabel || navSelection.modelId || "";
      const ref =
        previousRef ||
        (terminal
          ? agentReference({
              address: terminal,
              machine: machine && !String(terminal).includes("/") ? machine : null,
              app: effectiveFromHarness,
              state: currentStatus,
            })
          : "");

      onStatus({
        phase: "starting",
        message: `Starting ${meta.label}…`,
        harness: meta.id,
        label: meta.label,
      });
      const pkg = await buildHandoffPackage({
        exec,
        on: machine ?? null,
        blocks: blocks ?? [],
        fromLabel: fromLabelText,
        toLabel: toLabelText,
        previousRef: ref,
        prompt,
        maxChars: handoffMaxChars,
      });
      spawned = await spawnHarness({
        exec,
        run,
        selection: navSelection,
        cwd,
        on: machine ?? null,
        wait,
        now,
        timeoutMs,
        pollMs,
        blockedPeekDelayMs,
        onStatus: (status) =>
          onStatus({
            ...status,
            message: `Starting ${meta.label}…`,
            label: meta.label,
            harness: meta.id,
          }),
        onBlocked,
      });

      const seam = {
        fromHarness: effectiveFromHarness,
        fromModel,
        toHarness: targetHarness,
        toModel,
        fromTerminal: terminal || previousGen.terminal || null,
        handoffPath: pkg.handoffPath,
        digestPreview: pkg.digestPreview,
      };
      const nextConversation = appendGeneration(workingConversation, {
        harness: targetHarness,
        modelId: navSelection.modelId,
        modelLabel: navSelection.modelLabel,
        providerID: navSelection.providerID,
        effort: navSelection.effort,
        terminal: spawned.address,
        owned: true,
        sessionRef: spawned.sessionRef || null,
        frozenBlocksOfPrev: frozenBlocks ?? blocks ?? [],
        seam,
      });
      if (storage) {
        previousSelection = await readLastSelection(storage, machine ?? null);
        savedConversationId = nextConversation.id;
        await saveConversation(storage, nextConversation);
        if (navSelection.modelId) {
          await writeLastSelection(storage, machine ?? null, navSelection);
        }
      }
      if (deliver) {
        await deliver({
          terminal: spawned.address,
          prompt: pkg.wrappedPrompt,
          cleanPrompt: prompt,
          mode: "handoff",
          conversation: nextConversation,
          selection: navSelection,
          handoffPath: pkg.handoffPath,
        });
      }
      return {
        action: "handoff",
        conversation: nextConversation,
        terminal: spawned.address,
        prompt: pkg.wrappedPrompt,
        cleanPrompt: prompt,
        handoffPath: pkg.handoffPath,
        digest: pkg.digest,
        digestPreview: pkg.digestPreview,
        seam: nextConversation.generations.at(-1)?.seam || null,
        sessionRef: spawned.sessionRef || null,
        selection: navSelection,
      };
    }

    // Agnostic spawn: first prompt of a conversation with no active terminal.
    if (!workingConversation) {
      workingConversation = createConversation({ machine: machine ?? null, cwd });
    } else if (Array.isArray(workingConversation.generations) && workingConversation.generations.length > 0) {
      // Reuse a pure copy; appendGeneration accumulates below.
    }

    onStatus({
      phase: "starting",
      message: `Starting ${meta.label}…`,
      harness: meta.id,
      label: meta.label,
    });
    spawned = await spawnHarness({
      exec,
      run,
      selection: navSelection,
      cwd,
      on: machine ?? null,
      wait,
      now,
      timeoutMs,
      pollMs,
      blockedPeekDelayMs,
      onStatus: (status) =>
        onStatus({
          ...status,
          message: `Starting ${meta.label}…`,
          label: meta.label,
          harness: meta.id,
        }),
      onBlocked,
    });
    const nextConversation = appendGeneration(workingConversation, {
      harness: targetHarness,
      modelId: navSelection.modelId,
      modelLabel: navSelection.modelLabel,
      providerID: navSelection.providerID,
      effort: navSelection.effort,
      terminal: spawned.address,
      owned: true,
      sessionRef: spawned.sessionRef || null,
      frozenBlocksOfPrev: null,
      seam: null,
    });
    if (storage) {
      previousSelection = await readLastSelection(storage, machine ?? null);
      savedConversationId = nextConversation.id;
      await saveConversation(storage, nextConversation);
      if (navSelection.modelId) {
        await writeLastSelection(storage, machine ?? null, navSelection);
      }
    }
    if (deliver) {
      await deliver({
        terminal: spawned.address,
        prompt,
        cleanPrompt: prompt,
        mode: "spawn",
        conversation: nextConversation,
        selection: navSelection,
      });
    }
    return {
      action: "spawn",
      conversation: nextConversation,
      terminal: spawned.address,
      prompt,
      cleanPrompt: prompt,
      sessionRef: spawned.sessionRef || null,
      selection: navSelection,
    };
  } catch (err) {
    if (spawned?.address) {
      await removeTerminal({ exec, address: spawned.address });
    }
    if (storage && savedConversationId) {
      try {
        if (originalConversation) await saveConversation(storage, originalConversation);
        else await deleteConversation(storage, savedConversationId);
      } catch (_restoreErr) {}
      if (previousSelection) {
        try {
          await writeLastSelection(storage, machine ?? null, previousSelection);
        } catch (_restoreErr) {}
      }
    }
    if (onFallback) {
      try {
        onFallback({
          error: err,
          draft: prompt,
          terminal,
          conversation: originalConversation,
          selection: navSelection,
        });
      } catch (_err) {}
    }
    return {
      action: "failed",
      error: err,
      draft: prompt,
      terminal,
      conversation: originalConversation,
      selection: navSelection,
    };
  }
}

/**
 * Resolves a space's effective project folder, matching `spaces-plus`,
 * `new-pane`, and `new-menu-plus`:
 *   1. Pinned space's locked location (`spaces.pinned_locations[space.id]`),
 *   2. First live terminal pane's `cwd` inside that space's tabs,
 *   3. Herdr's `space.folder`.
 *
 * @param {object|null|undefined} space
 * @param {object} [options]
 * @param {Array<{tab?: string, cwd?: string|null}>} [options.panes]
 * @param {string[]} [options.pinnedSpaces]
 * @param {Record<string, string>|null} [options.pinnedLocations]
 * @returns {string}
 */
export function resolveSpaceFolder(
  space,
  { panes = [], pinnedSpaces = [], pinnedLocations = null } = {}
) {
  if (!space || typeof space !== "object") return "";
  const id = space.id;
  if (id && Array.isArray(pinnedSpaces) && pinnedSpaces.includes(id)) {
    const loc = pinnedLocations && typeof pinnedLocations === "object" ? pinnedLocations[id] : "";
    if (typeof loc === "string" && loc.trim()) return loc.trim();
  }
  const tabs = new Set((Array.isArray(space.tabs) ? space.tabs : []).map((tab) => tab?.id).filter(Boolean));
  if (tabs.size > 0 && Array.isArray(panes)) {
    const live = panes.find((pane) => pane && tabs.has(pane.tab) && typeof pane.cwd === "string" && pane.cwd.trim());
    if (live) return live.cwd.trim();
  }
  return typeof space.folder === "string" ? space.folder.trim() : "";
}

export { unwrapHandoffPrompt };
