// Harness-agnostic metadata, installation detection and launch/build helpers.
//
// Pure ESM: no `herdr` import. Host access is injected through `exec` so the
// same code runs under plain Node in tests and against local or remote machines.

/** Canonical harness metadata, in picker order. */
export const HARNESSES = Object.freeze([
  Object.freeze({
    id: "claude-code",
    label: "Claude Code",
    bin: "claude",
    icon: "claude",
    supportsRuntimeSwitch: true,
    aliases: Object.freeze(["claude", "claudecode", "claude code"]),
  }),
  Object.freeze({
    id: "codex",
    label: "Codex",
    bin: "codex",
    icon: "codex",
    supportsRuntimeSwitch: true,
    aliases: Object.freeze(["codex-cli", "openai-codex", "openai codex"]),
  }),
  Object.freeze({
    id: "opencode",
    label: "OpenCode",
    bin: "opencode",
    icon: "opencode",
    supportsRuntimeSwitch: true,
    aliases: Object.freeze(["open-code", "open code"]),
  }),
  Object.freeze({
    id: "copilot",
    label: "Copilot",
    bin: "copilot",
    icon: "copilot",
    supportsRuntimeSwitch: true,
    aliases: Object.freeze(["github-copilot", "github copilot", "gh-copilot"]),
  }),
  Object.freeze({
    id: "antigravity",
    label: "Antigravity",
    bin: "agy",
    icon: "antigravity",
    supportsRuntimeSwitch: true,
    aliases: Object.freeze(["agy", "anti-gravity", "anti gravity"]),
  }),
]);

/** Flat lookup from harness ids/aliases (lowercase, spaced and compact) to canonical ids. */
export const HARNESS_ALIASES = Object.freeze(
  Object.fromEntries(
    HARNESSES.flatMap((harness) => {
      const keys = [harness.id, ...harness.aliases];
      return keys.flatMap((key) => {
        const clean = String(key).trim().toLowerCase().replace(/\s+/g, " ");
        const compact = clean.replace(/[\s_-]+/g, "");
        return [
          [clean, harness.id],
          [compact, harness.id],
        ];
      });
    })
  )
);

/**
 * Normalizes an agent app id, alias or display name to a canonical harness id.
 * Unknown inputs come back as their cleaned lowercase form.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeHarnessId(raw) {
  const clean = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!clean) return "";
  return HARNESS_ALIASES[clean] || HARNESS_ALIASES[clean.replace(/[\s_-]+/g, "")] || clean;
}

/**
 * Returns the metadata for a harness id or alias, or null when unknown.
 * @param {unknown} raw
 * @returns {(typeof HARNESSES)[number] | null}
 */
export function getHarness(raw) {
  const id = normalizeHarnessId(raw);
  return HARNESSES.find((harness) => harness.id === id) || null;
}

const BIN_TO_HARNESS = new Map(HARNESSES.map((harness) => [harness.bin, harness]));

/** One shell command that prints `<bin>\t<path>` for every harness binary found. */
const DETECT_COMMAND = [
  `for b in ${HARNESSES.map((harness) => harness.bin).join(" ")}; do`,
  `p=$(command -v "$b" 2>/dev/null) || continue`,
  `[ -n "$p" ] && printf '%s\\t%s\\n' "$b" "$p"`,
  `done`,
  `exit 0`,
].join("; ");

/**
 * Checks which harness binaries are installed on the target machine (`on`).
 * Missing binaries are skipped by the shell command instead of failing it.
 * @param {object} options
 * @param {(command: string, args: string[], options: { on: string|null }) => Promise<{ code: number, stdout: string, stderr?: string }>} options.exec
 * @param {string|null} [options.on] remote machine, or null/undefined for local
 * @returns {Promise<{ installed: string[], paths: Record<string, string> }>}
 */
export async function detectInstalledHarnesses({ exec, on = null } = {}) {
  const res = await exec("sh", ["-lc", DETECT_COMMAND], { on });
  if (!res || res.code !== 0) {
    const detail = [res?.stderr, res?.stdout]
      .map((part) => String(part || "").trim())
      .filter(Boolean)
      .join(" ");
    throw new Error(
      detail ? `Harness detection failed: ${detail}` : `Harness detection failed (exit ${res?.code ?? "unknown"}).`
    );
  }
  const paths = {};
  const found = new Set();
  for (const raw of String(res.stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const bin = line.slice(0, tab).trim();
    const path = line.slice(tab + 1).trim();
    const harness = BIN_TO_HARNESS.get(bin);
    if (!harness || !path) continue;
    paths[harness.id] = path;
    found.add(harness.id);
  }
  return {
    installed: HARNESSES.filter((harness) => found.has(harness.id)).map((harness) => harness.id),
    paths,
  };
}

const AGY_EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/i;
const AGY_SUFFIX_LEVELS = new Set(["low", "medium", "high", "xhigh"]);

/** Whether an Antigravity model id names a Claude model (which rejects `--effort`). */
function isAgyClaudeModel(familyId) {
  return /(?:^|[/:])claude(?:$|[-._])/i.test(familyId);
}

/**
 * Builds the launch argv for one harness using the verified CLI flags, with
 * standard permission defaults only.
 * @param {object} options
 * @param {string} options.harness harness id or alias
 * @param {string|null} [options.modelId]
 * @param {string|null} [options.providerID] OpenCode provider for session pre-create
 * @param {string|null} [options.effort]
 * @param {string|null} [options.sessionId] OpenCode session already created
 * @param {string|null} [options.cwd] target working directory (handled by `hc run --cwd`)
 * @param {string|null} [options.on] remote machine (handled by `hc run --on`)
 * @returns {{ argv: string[], needsSessionPrecreate: boolean, precreateModel?: { id: string, providerID: string|null, variant: string } }}
 */
export function buildLaunchSpec({ harness, modelId = null, providerID = null, effort = null, sessionId = null } = {}) {
  const meta = getHarness(harness);
  if (!meta) throw new Error(`Unknown harness: ${harness}`);
  const model = String(modelId ?? "").trim();
  const level = String(effort ?? "").trim().toLowerCase();
  const session = String(sessionId ?? "").trim();

  if (meta.id === "claude-code") {
    const argv = ["claude"];
    if (model) argv.push("--model", model);
    if (level) argv.push("--effort", level);
    return { argv, needsSessionPrecreate: false };
  }

  if (meta.id === "codex") {
    const argv = ["codex"];
    if (model) argv.push("-m", model);
    if (level) argv.push("-c", `model_reasoning_effort="${level}"`);
    return { argv, needsSessionPrecreate: false };
  }

  if (meta.id === "copilot") {
    const argv = ["copilot"];
    if (model) argv.push("--model", model);
    if (level) argv.push("--reasoning-effort", level);
    return { argv, needsSessionPrecreate: false };
  }

  if (meta.id === "antigravity") {
    if (!model) return { argv: ["agy"], needsSessionPrecreate: false };
    const suffix = model.match(AGY_EFFORT_SUFFIX);
    const familyId = suffix ? model.slice(0, -suffix[0].length) : model;
    // An exact suffixed id is already the model the picker chose.
    if (suffix) return { argv: ["agy", "--model", model], needsSessionPrecreate: false };
    if (level && level !== "default") {
      if (isAgyClaudeModel(familyId)) {
        // Claude models only carry effort inside the suffixed id.
        return { argv: ["agy", "--model", `${model}-${level}`], needsSessionPrecreate: false };
      }
      if (AGY_SUFFIX_LEVELS.has(level)) {
        // Gemini models prefer the resolvable suffixed id over a separate flag.
        return { argv: ["agy", "--model", `${model}-${level}`], needsSessionPrecreate: false };
      }
      return { argv: ["agy", "--model", model, "--effort", level], needsSessionPrecreate: false };
    }
    return { argv: ["agy", "--model", model], needsSessionPrecreate: false };
  }

  // OpenCode's top-level TUI does not accept --model.
  if (session) {
    return { argv: ["opencode", "--session", session], needsSessionPrecreate: false };
  }
  if (model) {
    return {
      argv: ["opencode"],
      needsSessionPrecreate: true,
      precreateModel: {
        id: model,
        providerID: providerID || null,
        variant: level || "default",
      },
    };
  }
  return { argv: ["opencode"], needsSessionPrecreate: false };
}

/** Flattens supported label shapes into `[key, value]` pairs. */
function labelEntries(labels) {
  if (!labels) return [];
  if (Array.isArray(labels)) {
    return labels.flatMap((item) => {
      if (typeof item === "string") {
        const at = item.indexOf("=");
        return at > 0 ? [[item.slice(0, at), item.slice(at + 1)]] : [];
      }
      if (Array.isArray(item)) return [item];
      if (item && typeof item === "object") return Object.entries(item);
      return [];
    });
  }
  if (typeof labels === "object") return Object.entries(labels);
  return [];
}

/**
 * Builds the exact `hc run` argv for a background harness terminal.
 * @param {object} options
 * @param {string[]} options.argv harness argv from {@link buildLaunchSpec}
 * @param {string|null} [options.cwd]
 * @param {string|null} [options.on] remote machine
 * @param {Record<string, string>|Array<[string, string]>|string[]|null} [options.labels]
 * @returns {string[]}
 */
export function buildHcRunArgs({ argv = [], cwd = null, on = null, labels = null } = {}) {
  const labelArgs = [];
  for (const [key, value] of labelEntries(labels)) {
    if (!key || value === null || value === undefined || value === "") continue;
    labelArgs.push("--label", `${key}=${value}`);
  }
  return [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--no-notify",
    "--outlive-parent",
    "--keep",
    ...(cwd ? ["--cwd", cwd] : []),
    ...(on ? ["--on", on] : []),
    ...labelArgs,
    "--",
    ...argv,
  ];
}

/**
 * Parses the JSON printed by `hc run --bg --json`.
 * @param {string} stdout
 * @returns {{ address: string, state: string, raw: Record<string, any> }}
 */
export function parseHcRunOutput(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) throw new Error("hc run returned no output.");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Could not parse hc run output: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("hc run output is not a JSON object.");
  }
  const address = typeof parsed.address === "string" ? parsed.address.trim() : "";
  const state = typeof parsed.state === "string" ? parsed.state.trim() : "";
  if (!address || !state) {
    throw new Error("hc run output is missing an address or state.");
  }
  return { address, state, raw: parsed };
}
