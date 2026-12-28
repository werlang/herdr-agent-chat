// Sends that wait for a terminal still drawing its first screen. `hc send`
// gives a starting program about 5 s for its output to settle, then refuses.
// Copilot reports idle long before that, while it loads skills and MCP servers.

/** Sends tried in all; `hc` itself waits about 5 s in each refused one. */
const SEND_TRIES = 6;
const RETRY_MS = 400;

/**
 * Whether `hc send` refused because the program is still starting. Only a
 * refusal that also says nothing was typed counts, so a retry cannot
 * duplicate the message.
 * @param {{ code: number, stdout?: string, stderr?: string }} res
 * @returns {boolean}
 */
export function isStillStarting(res) {
  if (!res || res.code === 0) return false;
  const output = `${res.stderr || ""}\n${res.stdout || ""}`;
  return /still starting/i.test(output) && /nothing was typed/i.test(output);
}

/**
 * Runs a send again while the terminal is still starting.
 * @param {object} o
 * @param {() => Promise<{ code: number, stdout?: string, stderr?: string }>} o.send one `hc send`
 * @param {(ms: number) => Promise<any>} o.wait
 * @param {number} [o.tries]
 * @returns {Promise<{ code: number, stdout?: string, stderr?: string }>} the last result
 */
export async function sendWhenSettled({ send, wait, tries = SEND_TRIES }) {
  let res = await send();
  for (let n = 1; n < tries && isStillStarting(res); n++) {
    await wait(RETRY_MS);
    res = await send();
  }
  return res;
}
