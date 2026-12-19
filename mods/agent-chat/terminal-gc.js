// Lifetime of the background harness terminals a chat spawns.
//
// The rule: a spawned terminal lives as long as its parent chat, however long it
// sits idle. The parent is recorded as labels on the terminal itself, so it
// survives an app crash, a mod reload and a lost conversation store. Terminals
// the user started carry no label and are never touched; a spawned one the user
// opens in a pane becomes theirs.
//
// Pure ESM: no `herdr` import, so the rules run under plain Node in tests.

import { activeGeneration, removeTerminal } from "./harness-router.js";

/** The Herdr install that spawned the terminal: cores are shared between computers. */
export const APP_LABEL = "agent-chat.app";
/** The parent: `pane:<id>` of the chat, or `terminal:<address>` it sits beside. */
export const OWNER_LABEL = "agent-chat.owner";
/** Set once the user opened the terminal in a pane: it is theirs from then on. */
export const ADOPTED_LABEL = "agent-chat.adopted";

/**
 * Longest wait between a spawn and its generation being recorded. Addresses can
 * be reused, so a terminal created outside this window is another one.
 */
const SPAWN_WINDOW_MS = 5 * 60_000;

/** Statuses of an agent that is not running a turn or waiting for an answer. */
const RESTING = new Set(["idle", "done", "error"]);

/** The owner key of a chat, or null when nothing durable identifies it. */
export function ownerKey({ paneId = null, hostTerminal = null } = {}) {
  if (paneId) return `pane:${paneId}`;
  return hostTerminal ? `terminal:${hostTerminal}` : null;
}

/** Labels that bind a spawned terminal to its chat. */
export function ownerLabels(appId, owner) {
  return { [APP_LABEL]: appId, ...(owner ? { [OWNER_LABEL]: owner } : {}) };
}

/**
 * Whether the parent still exists. A machine whose layout is not loaded (app
 * starting, connection lost) lists no spaces: its panes are unknown, not closed.
 * @param {string} owner
 * @param {{panes: Array<object>, spaces: Array<object>, terminals: Array<object>}} world
 */
export function ownerAlive(owner, { panes = [], spaces = [], terminals = [] }) {
  const split = owner.indexOf(":");
  const id = owner.slice(split + 1);
  const machine = id.includes("/") ? id.slice(0, id.indexOf("/")) : null;
  if (!spaces.some((space) => (space.machine ?? null) === machine)) return true;
  if (owner.slice(0, split) === "pane") return panes.some((pane) => pane.pane === id);
  return terminals.some((terminal) => terminal.address === id && terminal.state === "live");
}

/** Whether a terminal created at `createdMs` is the one the generation recorded. */
export function isSpawnOf(createdMs, startedAt) {
  const age = startedAt - createdMs;
  return age >= 0 && age <= SPAWN_WINDOW_MS;
}

/** Each terminal address's latest recorded owned generation. */
function ownedGenerations(conversations) {
  const found = new Map();
  for (const conversation of conversations) {
    const active = activeGeneration(conversation);
    for (const generation of conversation.generations || []) {
      if (generation?.owned !== true || !generation.terminal) continue;
      found.set(generation.terminal, { conversation, active, generation, startedAt: Date.parse(generation.startedAt) });
    }
  }
  return found;
}

/**
 * Sorts the live terminals this install's chats spawned.
 *
 * `orphans` lost their parent. `superseded` were replaced by a harness switch in
 * a chat that is still open. `adopted` are open in a pane of the user's.
 * Terminals from before labels are known only by the conversation store, and are
 * orphans when no chat shows that conversation.
 *
 * @param {object} options
 * @param {string} options.appId
 * @param {{panes: Array<object>, spaces: Array<object>, terminals: Array<object>}} options.world
 * @param {Array<object>} options.conversations
 * @param {Set<string>} options.openConversations ids shown by a chat
 * @param {Set<string>} options.inUse terminals shown by a chat
 */
export function planTerminalGc({ appId, world, conversations = [], openConversations = new Set(), inUse = new Set() }) {
  const plan = { orphans: [], superseded: [], adopted: [] };
  const recorded = ownedGenerations(conversations);
  const live = new Set(world.terminals.filter((t) => t.state === "live").map((t) => t.address));
  const attached = new Set(world.panes.map((pane) => pane.terminal).filter(Boolean));
  for (const { address, state, labels } of world.terminals) {
    if (state !== "live" || labels?.[ADOPTED_LABEL]) continue;
    const app = labels?.[APP_LABEL];
    if (app && app !== appId) continue;
    const record = recorded.get(address);
    if (!app && !record) continue;
    if (attached.has(address) || labels?.where) {
      plan.adopted.push({ address, startedAt: app ? null : record.startedAt });
      continue;
    }
    if (inUse.has(address)) continue;
    const owner = app ? labels[OWNER_LABEL] : null;
    if (!owner && !record) continue;
    const parentAlive = owner
      ? ownerAlive(owner, world)
      : openConversations.has(record.conversation.id) ||
        // The terminal this conversation was started beside is still open.
        record.conversation.generations.some((g) => g.owned !== true && live.has(g.terminal));
    if (!parentAlive) {
      plan.orphans.push({ address, startedAt: owner ? null : record.startedAt });
    } else if (record && record.generation !== record.active && record.active?.terminal) {
      plan.superseded.push({ address, startedAt: record.startedAt, successor: record.active.terminal });
    }
  }
  return plan;
}

/** Reads one terminal fresh, or null when it is gone. */
async function readTerminal(exec, address) {
  const res = await exec("hc", ["get", address, "--json"]);
  return res?.code === 0 ? JSON.parse(res.stdout) : null;
}

const isResting = (info) =>
  RESTING.has(typeof info?.status === "string" ? info.status : info?.status?.state);

/**
 * Carries out a plan, reading each terminal fresh first. Orphans are ended and
 * removed. Superseded ones wait until the new agent finished its first turn,
 * since the handoff invites it to inspect them, and are then ended but kept, so
 * their output stays readable.
 *
 * @param {object} options
 * @param {Function} options.exec
 * @param {ReturnType<typeof planTerminalGc>} options.plan
 * @param {(address: string) => boolean} [options.confirmed] whether an earlier pass already agreed
 * @returns {Promise<string[]>} the addresses ended
 */
export async function runTerminalGc({ exec, plan, confirmed = () => true }) {
  const ended = [];
  const each = async (list, act) => {
    for (const item of list) {
      try {
        const info = await readTerminal(exec, item.address);
        if (info?.state !== "live" || info.labels?.[ADOPTED_LABEL]) continue;
        if (item.startedAt !== null && !isSpawnOf(info.created_ms, item.startedAt)) continue;
        await act(item, info);
      } catch (_err) {}
    }
  };
  await each(plan.adopted, ({ address }) => exec("hc", ["label", address, `${ADOPTED_LABEL}=1`]));
  await each(plan.orphans, async ({ address }, info) => {
    if (info.labels?.where || !confirmed(address)) return;
    await removeTerminal({ exec, address });
    ended.push(address);
  });
  await each(plan.superseded, async ({ address, successor }, info) => {
    if (info.labels?.where || !confirmed(address) || !isResting(info)) return;
    const next = await readTerminal(exec, successor);
    if (next?.state !== "live" || !(next.turn >= 1) || !isResting(next)) return;
    await exec("hc", ["kill", address]);
    ended.push(address);
  });
  return ended;
}

/**
 * The terminals to end when a chat closes: those bound to it and those its
 * conversation spawned, except adopted ones and any another chat shows. Finished
 * ones count too: a harness switch leaves them readable until now.
 * @returns {string[]}
 */
export function terminalsToClose({ appId, owner, conversation, world, inUse = new Set() }) {
  const recorded = ownedGenerations(conversation ? [conversation] : []);
  const attached = new Set(world.panes.map((pane) => pane.terminal).filter(Boolean));
  return world.terminals
    .filter(({ address, labels, created_ms }) => {
      if (labels?.[ADOPTED_LABEL] || labels?.where) return false;
      if (attached.has(address) || inUse.has(address)) return false;
      const app = labels?.[APP_LABEL];
      if (app) return app === appId && (labels[OWNER_LABEL] === owner || recorded.has(address));
      return recorded.has(address) && isSpawnOf(created_ms, recorded.get(address).startedAt);
    })
    .map(({ address }) => address);
}
