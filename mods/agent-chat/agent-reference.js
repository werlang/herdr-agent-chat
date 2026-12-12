// The line that points another agent at this chat's agent terminal. The first
// token is the hc address it can act on (`t9`, or `machine/t9`); the rest is
// context so the line explains itself when pasted into another prompt.
//
// Shaped like the tab menu's Copy reference, and kept free of `herdr` imports
// so the format can be tested with plain Node.

/**
 * One pasteable reference line.
 * @param {object} info
 * @param {string} info.address the terminal's hc address
 * @param {string|null} [info.machine] the space's machine, when the address is not already qualified
 * @param {string|null} [info.app] the agent's reported app ("opencode", "claude-code", …)
 * @param {string|null} [info.state] the reported state word ("working", "blocked", …)
 * @param {string|null} [info.title] the agent's title
 * @param {{id: string, name: string}|null} [info.tab] the tab the agent lives in
 * @param {{id: string, name: string}|null} [info.space] the space the tab belongs to
 * @param {string|null} [info.cwd] the agent's live folder
 * @returns {string} the reference line, or "" without an address
 */
export function agentReference(info) {
  const raw = String(info?.address ?? "").trim();
  if (!raw) return "";
  const machine = info?.machine;
  const address = machine && !raw.includes("/") ? `${machine}/${raw}` : raw;

  const bits = [];
  const app = info?.app || "";
  const state = info?.state || "";
  const head = [app, state].filter(Boolean).join(" ");
  if (head) bits.push(head);

  const title = String(info?.title ?? "").trim();
  if (title && title !== app) bits.push(`"${title}"`);

  if (info?.tab) bits.push(`tab "${info.tab.name}" (${info.tab.id})`);
  if (info?.space) bits.push(`space "${info.space.name}" (${info.space.id})`);
  if (info?.cwd) bits.push(String(info.cwd));
  bits.push(`hc: get/read/send/wait ${address}`);

  return `${address} — herdr · ${bits.join(" · ")}`;
}
