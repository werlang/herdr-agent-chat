import { agents, closeOverlay, exec, notify, readTextFile, terminals, window } from "herdr";
import { terminalMachine } from "./transcript-blocks.js";

/** Verifies the source agent is idle before starting a handoff. */
function ensureSourceReady(source) {
  const agent = agents().find(({ address }) => address === source);
  const terminal = terminals().find(({ address }) => address === source);
  const state = agent?.status ?? terminal?.status?.state ?? terminal?.status;
  if (!terminal || !["idle", "done"].includes(state)) {
    throw new Error("Wait for the source agent to be idle, then try again.");
  }
}

/** Asks the agent with the live conversation to write a self-contained handoff. */
export function handoffPrompt(path) {
  return [
    "Prepare a handoff for a fresh coding agent taking over this session. Write the complete handoff in Markdown to this exact file:",
    JSON.stringify(path),
    "",
    "Include the user's goals, constraints and corrections, the current state of the work, important decisions and their reasons, relevant files or artifacts, commands or tests run and their results, unresolved issues, and concrete next steps. Carry enough context from earlier turns for the next agent to continue independently. Distinguish completed work from plans and state what remains unverified. Omit credentials and secrets.",
    "Write the handoff directly and end the turn without a confirmation message. Leave project files untouched.",
  ].join("\n");
}

/** Reads the core's status rather than the app's viewed status. */
async function sourceTerminal(source) {
  const result = await exec("hc", ["get", source, "--json"]);
  if (result.code !== 0) throw new Error("The source terminal is unavailable.");
  return JSON.parse(result.stdout);
}

/** The CLI writes structured failures to stdout when JSON is requested. */
function coreError(result) {
  try { return JSON.parse(result.stdout).error; } catch { return null; }
}

/** Asks only the source agent to write the private temporary handoff. */
async function requestHandoff(source, on) {
  const result = !on && window()?.platform === "windows"
    ? await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      '$dir = Join-Path ([System.IO.Path]::GetTempPath()) ("herdr-handoff-" + [guid]::NewGuid()); [void][System.IO.Directory]::CreateDirectory($dir); Join-Path $dir "handoff.md"'])
    : await exec("mktemp", ["-d", "/tmp/herdr-handoff.XXXXXXXX"], { on });
  const temp = result.stdout.trim();
  if (result.code !== 0 || !temp) throw new Error("Could not create a private handoff file.");
  const path = /[\\/]handoff\.md$/i.test(temp) ? temp : `${temp}/handoff.md`;
  const state = (await sourceTerminal(source)).status?.state;
  if (!["idle", "done"].includes(state)) throw new Error("The source agent is no longer idle.");
  const statusGuard = state === "idle" ? ["--if", "idle"] : [];
  const message = ["--", source, handoffPrompt(path)];
  let sent = await exec("hc", ["send", "--json", ...statusGuard, ...message]);
  // The app can call a viewed agent idle while the core still reports done.
  // A status mismatch guarantees nothing was typed, so retry only that transition.
  if (sent.code !== 0 && state === "idle" && coreError(sent)?.kind === "status_mismatch") {
    if ((await sourceTerminal(source)).status?.state === "done") {
      sent = await exec("hc", ["send", "--json", ...message]);
    }
  }
  if (sent.code !== 0) throw new Error(coreError(sent)?.message || sent.stderr.trim() || "Could not send the handoff request.");
  return { path, startTurn: JSON.parse(sent.stdout).turn };
}

/** Waits for the source turn and file without asking the user to continue. */
async function waitForSourceHandoff(source, on, path, startTurn, cx) {
  const deadline = Date.now() + 300_000;
  let sourceWaiting = false;
  while (Date.now() < deadline) {
    const terminal = await sourceTerminal(source);
    const state = terminal.status?.state;
    const pending = state === "blocked";
    if (pending && !sourceWaiting) {
      notify({ title: "Handoff paused", body: "The source agent needs your attention.", level: "warning" });
    }
    sourceWaiting = pending;
    if (terminal.state !== "live" || state === "error") throw new Error("The source agent stopped before the handoff was ready.");
    if (["idle", "done"].includes(state)) {
      const text = await readTextFile(path, { on });
      if (text?.trim()) return text;
      if (terminal.turn > startTurn) throw new Error("The source agent finished without writing the handoff.");
    }
    await new Promise((resolve) => cx.timer.after(1000, resolve));
  }
  throw new Error("The handoff did not finish within five minutes.");
}

/** Starts handoff preparation using Herdr's unified notify() toast and copies the result to the clipboard. */
export function startHandoff(source, cx) {
  try {
    ensureSourceReady(source);
  } catch (err) {
    notify({ title: "Handoff unavailable", body: err.message, level: "warning" });
    return;
  }
  const on = terminalMachine(source);
  const preparingToast = notify({
    title: "Preparing handoff…",
    body: "Waiting for the current agent",
    level: "info",
    timeout: 300_000,
  });
  cx.spawn(async (cx) => {
    let path = "";
    let text = "";
    try {
      const req = await requestHandoff(source, on);
      path = req.path;
      text = await waitForSourceHandoff(source, on, path, req.startTurn, cx);
      cx.write_to_clipboard(text.trimEnd());
      if (preparingToast) closeOverlay(preparingToast);
      notify({
        title: "Handoff copied to clipboard",
        body: "Paste it into a new agent session.",
        level: "success",
      });
    } catch (err) {
      const message = String(err?.message ?? err);
      const body = text ? `${message} Handoff saved at ${path}.` : message;
      if (preparingToast) closeOverlay(preparingToast);
      notify({ title: "Handoff interrupted", body, level: "warning" });
    }
  });
}
