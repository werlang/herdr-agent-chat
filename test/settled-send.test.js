import assert from "node:assert/strict";
import test from "node:test";
import { isStillStarting, sendWhenSettled } from "../mods/agent-chat/settled-send.js";

const starting = {
  code: 5,
  stdout: "",
  stderr: '{"error":{"hint":"nothing was typed; check hc read t1, then retry","kind":"unavailable","message":"t1 is still starting: its output has not settled"}}',
};
const sent = { code: 0, stdout: '{"started":true}', stderr: "" };

/** Runs a send whose attempts give `results` in order (the last one repeats). */
async function run(results, tries) {
  let calls = 0;
  const res = await sendWhenSettled({
    send: async () => results[Math.min(calls++, results.length - 1)],
    wait: async () => {},
    tries,
  });
  return { res, calls };
}

test("a send refused while the program starts is tried again until it lands", async () => {
  assert.deepEqual(await run([starting, starting, sent]), { res: sent, calls: 3 });
});

test("a delivered send is never repeated", async () => {
  assert.deepEqual(await run([sent]), { res: sent, calls: 1 });
});

test("any other failure is returned at once", async () => {
  const blocked = { code: 5, stdout: "", stderr: "t1 is blocked; nothing was typed" };
  assert.deepEqual(await run([blocked]), { res: blocked, calls: 1 });
  assert.equal(isStillStarting({ code: 5, stderr: "t1 is still starting" }), false);
});

test("a terminal that never settles gives its refusal back", async () => {
  assert.deepEqual(await run([starting], 3), { res: starting, calls: 3 });
});
