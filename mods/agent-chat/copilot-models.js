// Copilot's model catalogue (via `copilot --acp`) and session-only model +
// reasoning effort switching.
//
// Copilot CLI has no `/effort` slash command, so switching reasoning effort
// drives its `/model` picker (search by model id, step `←`/`→` to the target
// effort, confirm with Enter) and closes the picker cleanly on any error.

import { composerHits } from "./session-commands.js";

/**
 * Queries Copilot's ACP server over stdio for available models and each
 * model's supported reasoning effort levels. Keeps stdin open until every
 * reply arrives and removes the temporary session directory before exiting.
 * Run under sh with an exec timeout to bound an unresponsive server.
 */
export const COPILOT_MODEL_DISCOVERY = String.raw`
command -v copilot >/dev/null || exit 1
pipes=$(mktemp -d) || exit 1
server=
sid=
trap 'if [ -n "$server" ]; then kill "$server" 2>/dev/null; wait "$server" 2>/dev/null; fi; [ -n "$sid" ] && rm -rf "$HOME/.copilot/session-state/$sid" 2>/dev/null; rm -f "$pipes/in" "$pipes/out"; rmdir "$pipes" 2>/dev/null' 0
trap 'exit 1' HUP INT TERM
mkfifo "$pipes/in" "$pipes/out" || exit 1
copilot --acp --disable-builtin-mcps --no-custom-instructions --disable-client-telemetry <"$pipes/in" >"$pipes/out" 2>/dev/null &
server=$!
exec 3>"$pipes/in" 4<"$pipes/out"
rm -f "$pipes/in" "$pipes/out"
rmdir "$pipes"

read_reply() {
  while IFS= read -r line <&4; do
    printf '%s\n' "$line"
    if printf '%s\n' "$line" | grep -Eq "\"id\"[[:space:]]*:[[:space:]]*$1[[:space:]]*[,}]"; then
      return 0
    fi
  done
  return 1
}

printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n' >&3
read_reply 1 >/dev/null || exit 1
printf '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}\n' >&3
reply=$(read_reply 2) || exit 1
sid=$(printf '%s\n' "$reply" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -n 1)
printf '%s\n' "$reply"

ids=$(printf '%s\n' "$reply" | grep -o '"modelId":"[^"]*"' | sed 's/"modelId":"//;s/"$//')
req_id=2
for mid in $ids; do
  [ "$mid" = "auto" ] && continue
  req_id=$((req_id + 1))
  printf '{"jsonrpc":"2.0","id":%d,"method":"session/set_config_option","params":{"sessionId":"%s","configId":"model","value":"%s"}}\n' "$req_id" "$sid" "$mid" >&3
  read_reply "$req_id" || break
done
`;

const PICKER_OPEN = /←\/→ reasoning effort|Search models…/i;

/** "GPT-6 Luna" → "gpt-6-luna", the id `/model <id>` takes. */
export function copilotModelId(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

/** Normalizes Copilot's display effort ("Extra High", "Medium", "—") to an id. */
export function normalizeCopilotEffort(value) {
  const s = String(value || "")
    .trim()
    .toLowerCase();
  if (!s || s === "—" || s === "-") return null;
  if (s === "extra high" || s === "x-high") return "xhigh";
  return s;
}

/**
 * Parses `copilot --acp` stdout for available models and per-model efforts.
 * @param {string} stdout
 * @returns {Array<{id: string, label: string, description: string, efforts: string[], defaultEffort: string|null}>}
 */
export function parseCopilotModelsResponse(stdout) {
  const byId = new Map();
  const models = [];
  const configSnapshots = [];

  for (const raw of String(stdout || "").split("\n")) {
    const line = raw.trim();
    if (!line || !line.startsWith("{")) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_err) {
      continue;
    }
    const list = msg?.result?.models?.availableModels;
    if (Array.isArray(list)) {
      for (const entry of list) {
        const id = String(entry?.modelId || "").trim();
        if (!id || byId.has(id)) continue;
        const model = {
          id,
          label: String(entry?.name || id).trim(),
          description: String(entry?.description || "").trim(),
          efforts: [],
          defaultEffort: null,
        };
        byId.set(id, model);
        models.push(model);
      }
    }
    if (Array.isArray(msg?.result?.configOptions)) {
      configSnapshots.push(msg.result.configOptions);
    }
  }

  for (const options of configSnapshots) {
    const modelOpt = options.find((c) => c?.id === "model");
    const effortOpt = options.find((c) => c?.id === "reasoning_effort");
    const model = modelOpt?.currentValue ? byId.get(String(modelOpt.currentValue)) : null;
    if (!model || !effortOpt || !Array.isArray(effortOpt.options)) continue;
    const efforts = effortOpt.options
      .map((o) => normalizeCopilotEffort(o?.value))
      .filter(Boolean);
    if (efforts.length > 0) {
      model.efforts = [...new Set(efforts)];
      model.defaultEffort = normalizeCopilotEffort(effortOpt.currentValue) || model.efforts[0];
    }
  }

  return models;
}

/** Whether Copilot's `/model` picker overlay is visible on screen. */
export function isCopilotPickerOpen(text) {
  return PICKER_OPEN.test(String(text || ""));
}

/**
 * Reads the highlighted model row from Copilot's `/model` picker:
 * `❯ Claude Haiku 5.5 ✓      100K 936K  ← High →`
 * @param {string} text
 * @returns {{label: string, id: string, effort: string|null}|null}
 */
export function parseCopilotHighlightedRow(text) {
  for (const raw of String(text || "").split("\n")) {
    const line = raw.replace(/\s*┃\s*$/, "");
    // Ignore the search input box ("  ❯ claude-haiku-5.5" or "  ❯  Search models…").
    if (!/^\s*❯\s+\S/.test(line)) continue;
    const afterArrow = line.replace(/^\s*❯\s+/, "");
    // A model row has at least two columns separated by 2+ spaces.
    const cols = afterArrow.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const label = cols[0].replace(/\s*\(default\)|\s*[*✓]+/g, "").trim();
    if (!label) continue;
    const effortMatch = /←\s*([^→]+?)\s*→/.exec(afterArrow);
    const effort = effortMatch
      ? normalizeCopilotEffort(effortMatch[1])
      : normalizeCopilotEffort(cols[cols.length - 1]);
    return { label, id: copilotModelId(label), effort };
  }
  return null;
}

/** Converts an ASCII string into `hc keys` key names. */
function textToKeys(text) {
  return [...String(text)].map((ch) => (ch === " " ? "space" : ch));
}

/** Closes Copilot's `/model` picker even when the search box holds text. */
async function closeCopilotPicker({ read, keys, wait }) {
  for (let i = 0; i < 3; i++) {
    const screen = await read();
    if (!isCopilotPickerOpen(screen)) return screen;
    await keys(["escape"]);
    await wait(150);
  }
  return await read();
}

/**
 * Applies a session-only Copilot model and/or reasoning effort choice.
 * Uses `/model <id>` when no effort needs setting, and drives Copilot's
 * `/model` picker when setting reasoning effort.
 * @param {object} io
 * @param {{id: string, label: string, efforts?: string[]}} io.model
 * @param {string|null} io.effort
 * @param {() => Promise<string>} io.read
 * @param {(keys: string[]) => Promise<any>} io.keys
 * @param {(command: string) => Promise<any>} io.send
 * @param {(ms: number) => Promise<any>} io.wait
 * @returns {Promise<string>} final screen text
 */
export async function applyCopilotModel({ model, effort, read, keys, send, wait }) {
  if (!model?.id) throw new Error("Choose a Copilot model first.");
  const targetEffort = normalizeCopilotEffort(effort);
  const efforts = Array.isArray(model.efforts) ? model.efforts : [];

  if (!targetEffort || efforts.length === 0) {
    await send(`/model ${model.id}`);
    return await read();
  }

  let initial = await read();
  if (isCopilotPickerOpen(initial)) {
    initial = await closeCopilotPicker({ read, keys, wait });
    if (isCopilotPickerOpen(initial)) {
      throw new Error("Close Copilot's /model picker in the terminal first.");
    }
  }

  const command = "/model";
  const before = composerHits(initial, command);
  await keys(textToKeys(command));
  let typed = false;
  for (let i = 0; i < 12 && !typed; i++) {
    await wait(100);
    typed = composerHits(await read(), command) > before;
  }
  if (!typed) {
    await keys(Array(command.length).fill("backspace"));
    throw new Error("The terminal's prompt is not empty or not ready, so /model was not sent.");
  }

  await keys(["enter"]);
  let screen = "";
  let opened = false;
  for (let i = 0; i < 20 && !opened; i++) {
    await wait(120);
    screen = await read();
    opened = isCopilotPickerOpen(screen);
  }
  if (!opened) {
    throw new Error("Copilot's /model picker did not open.");
  }

  try {
    await keys(textToKeys(model.id));
    let row = null;
    for (let i = 0; i < 12; i++) {
      await wait(120);
      screen = await read();
      row = parseCopilotHighlightedRow(screen);
      if (row?.id === model.id) break;
    }

    // Handle prefix matches (e.g. `claude-sonnet-5` matching `claude-sonnet-5.5` first).
    for (let step = 0; step < 10 && row?.id !== model.id; step++) {
      await keys(["down"]);
      await wait(120);
      screen = await read();
      row = parseCopilotHighlightedRow(screen);
    }

    if (!row || row.id !== model.id) {
      throw new Error(`Could not find ${model.label} in Copilot's /model picker.`);
    }

    const maxSteps = Math.max(efforts.length + 2, 8);
    let lastDir = "right";
    for (let step = 0; step < maxSteps && row.effort !== targetEffort; step++) {
      const curIdx = efforts.indexOf(row.effort);
      const tgtIdx = efforts.indexOf(targetEffort);
      const dir = curIdx >= 0 && tgtIdx >= 0 ? (tgtIdx > curIdx ? "right" : "left") : lastDir;
      const prevEffort = row.effort;
      await keys([dir]);
      await wait(120);
      screen = await read();
      row = parseCopilotHighlightedRow(screen);
      if (!row || row.id !== model.id) {
        throw new Error(`Lost selection for ${model.label} in Copilot's /model picker.`);
      }
      if (row.effort === prevEffort) {
        // Reached an end without matching: try the other direction once.
        if (curIdx >= 0 && tgtIdx >= 0) break;
        lastDir = dir === "right" ? "left" : "right";
      }
    }

    if (row.effort !== targetEffort) {
      throw new Error(`Could not set ${model.label} reasoning effort to ${targetEffort}.`);
    }

    await keys(["enter"]);
    for (let i = 0; i < 15; i++) {
      await wait(120);
      screen = await read();
      if (!isCopilotPickerOpen(screen)) break;
    }
    return screen;
  } catch (err) {
    await closeCopilotPicker({ read, keys, wait }).catch(() => {});
    throw err;
  }
}
