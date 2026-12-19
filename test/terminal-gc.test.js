import test from "node:test";
import assert from "node:assert/strict";

import {
  ADOPTED_LABEL,
  ownerAlive,
  ownerKey,
  ownerLabels,
  planTerminalGc,
  runTerminalGc,
  terminalsToClose,
} from "../mods/agent-chat/terminal-gc.js";

const START = Date.parse("2026-12-17T14:00:00.000Z");
const gen = (terminal, owned = true) => ({ terminal, owned, startedAt: new Date(START).toISOString() });
const conv = (id, ...generations) => ({ id, activeIndex: generations.length - 1, generations });
const term = (address, labels = {}, extra = {}) => ({ address, state: "live", created_ms: START - 2000, labels, ...extra });
const bound = (address, pane, extra = {}) => term(address, { ...ownerLabels("me", `pane:${pane}`), ...extra });
const world = ({ panes = [], terminals = [], spaces = [{ machine: null }] } = {}) => ({ panes, terminals, spaces });
const addresses = (list) => list.map((item) => item.address);

/** Fake `hc`: serves `get` from `infos`, records everything else. */
function fakeHc(infos) {
  const calls = [];
  const exec = async (_command, args) => {
    if (args[0] !== "get") {
      calls.push(args.join(" "));
      return { code: 0, stdout: "" };
    }
    const info = infos[args[1]];
    return info ? { code: 0, stdout: JSON.stringify(info) } : { code: 1, stdout: "" };
  };
  return { exec, calls };
}

test("a spawned terminal lives while its chat's pane exists and is an orphan once it is gone", () => {
  const terminals = [bound("t2", "p1"), bound("t3", "p2")];
  const plan = planTerminalGc({ appId: "me", world: world({ panes: [{ pane: "p1", mod: "agent-chat" }], terminals }) });
  assert.deepEqual(addresses(plan.orphans), ["t3"]);
  assert.deepEqual(plan.superseded, []);
});

test("the user's terminals and another computer's are never planned", () => {
  const terminals = [term("t1"), term("t2", ownerLabels("other", "pane:gone"))];
  const plan = planTerminalGc({ appId: "me", world: world({ terminals }), conversations: [conv("a", gen("t1", false), gen("t2"))] });
  assert.deepEqual(plan, { orphans: [], superseded: [], adopted: [] });
});

test("a spawned terminal opened in a pane is adopted, and stays so after that pane closes", () => {
  const plan = planTerminalGc({ appId: "me", world: world({ panes: [{ pane: "p9", terminal: "t2" }], terminals: [bound("t2", "gone")] }) });
  assert.deepEqual(addresses(plan.adopted), ["t2"]);
  assert.deepEqual(plan.orphans, []);
  const later = planTerminalGc({ appId: "me", world: world({ terminals: [bound("t2", "gone", { [ADOPTED_LABEL]: "1" })] }) });
  assert.deepEqual(later.orphans, []);
});

test("a terminal another chat shows is spared even when its own parent is gone", () => {
  const plan = planTerminalGc({ appId: "me", world: world({ terminals: [bound("t2", "gone")] }), inUse: new Set(["t2"]) });
  assert.deepEqual(plan.orphans, []);
});

test("a parent on a machine whose layout is not loaded counts as alive", () => {
  assert.equal(ownerAlive("pane:rpi5/p1", world()), true);
  assert.equal(ownerAlive("pane:p1", world({ spaces: [] })), true);
  assert.equal(ownerAlive("pane:rpi5/p1", world({ spaces: [{ machine: "rpi5" }] })), false);
});

test("a chat without its own pane is bound to the terminal it sits beside", () => {
  assert.equal(ownerKey({ paneId: "p1", hostTerminal: "t1" }), "pane:p1");
  assert.equal(ownerKey({ hostTerminal: "t1" }), "terminal:t1");
  assert.equal(ownerKey({}), null);
  assert.equal(ownerAlive("terminal:t1", world({ terminals: [term("t1")] })), true);
  assert.equal(ownerAlive("terminal:t1", world({ terminals: [term("t1", {}, { state: "finished" })] })), false);
});

test("a harness switch supersedes the old terminal, not the active one", () => {
  const plan = planTerminalGc({
    appId: "me",
    world: world({ panes: [{ pane: "p1" }], terminals: [bound("t2", "p1"), bound("t3", "p1")] }),
    conversations: [conv("a", gen("t2"), gen("t3"))],
  });
  assert.deepEqual(plan.superseded, [{ address: "t2", startedAt: START, successor: "t3" }]);
  assert.deepEqual(plan.orphans, []);
});

test("terminals from before labels follow their stored conversation", () => {
  const options = { appId: "me", world: world({ terminals: [term("t2")] }), conversations: [conv("a", gen("t2"))] };
  assert.deepEqual(planTerminalGc(options).orphans, [{ address: "t2", startedAt: START }]);
  assert.deepEqual(planTerminalGc({ ...options, openConversations: new Set(["a"]) }).orphans, []);
  // Drawn by the layout beside the user's t1: not instantiated, yet not closed.
  const beside = world({ terminals: [term("t1"), term("t2")] });
  assert.deepEqual(planTerminalGc({ ...options, world: beside, conversations: [conv("a", gen("t1", false), gen("t2"))] }).orphans, []);
});

test("orphans end even mid-turn, but only once confirmed, unattached and not a reused address", async () => {
  const infos = {
    t2: term("t2", {}, { status: { state: "working" } }),
    t3: term("t3"),
    t4: term("t4", { where: "space / 1" }),
    t5: term("t5", {}, { created_ms: START + 1000 }),
  };
  const { exec, calls } = fakeHc(infos);
  const orphans = ["t2", "t3", "t4", "t5", "t6"].map((address) => ({ address, startedAt: address === "t5" ? START : null }));
  const ended = await runTerminalGc({
    exec,
    plan: { orphans, superseded: [], adopted: [] },
    confirmed: (address) => address !== "t3",
  });
  assert.deepEqual(ended, ["t2"]);
  assert.deepEqual(calls, ["kill t2", "rm t2"]);
});

test("a superseded terminal waits for the new agent's first turn, then stays readable", async () => {
  const plan = { orphans: [], adopted: [], superseded: [{ address: "t2", startedAt: START, successor: "t3" }] };
  const old = term("t2", {}, { status: { state: "idle" }, turn: 4 });
  const pass = async (next, info = old) => {
    const { exec, calls } = fakeHc({ t2: info, t3: next });
    await runTerminalGc({ exec, plan });
    return calls;
  };
  assert.deepEqual(await pass(term("t3", {}, { status: { state: "idle" }, turn: 0 })), []);
  assert.deepEqual(await pass(term("t3", {}, { status: { state: "working" }, turn: 1 })), []);
  assert.deepEqual(await pass(term("t3", {}, { status: { state: "blocked" }, turn: 1 })), []);
  assert.deepEqual(await pass(undefined), []);
  const done = term("t3", {}, { status: { state: "done" }, turn: 1 });
  assert.deepEqual(await pass(done, { ...old, status: { state: "working" } }), []);
  assert.deepEqual(await pass(done), ["kill t2"]);
});

test("adoption is written on the terminal", async () => {
  const { exec, calls } = fakeHc({ t2: term("t2", { where: "space / 1" }) });
  await runTerminalGc({ exec, plan: { orphans: [], superseded: [], adopted: [{ address: "t2", startedAt: null }] } });
  assert.deepEqual(calls, [`label t2 ${ADOPTED_LABEL}=1`]);
});

test("closing a chat ends what it spawned and nothing else", () => {
  const terminals = [
    term("t1"),
    bound("t2", "p1"),
    term("t3"),
    bound("t4", "p1", { [ADOPTED_LABEL]: "1" }),
    bound("t5", "p1"),
    bound("t6", "p1"),
    bound("t7", "p2"),
    term("t8", {}, { created_ms: START + 60_000 }),
  ];
  const closing = terminalsToClose({
    appId: "me",
    owner: "pane:p1",
    conversation: conv("a", gen("t1", false), gen("t3"), gen("t8")),
    world: world({ panes: [{ pane: "p5", terminal: "t5" }], terminals }),
    inUse: new Set(["t6"]),
  });
  assert.deepEqual(closing, ["t2", "t3"]);
});
