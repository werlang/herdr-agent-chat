# Agent Chat

Start in Claude Code, carry on in Codex, in the same conversation. One native chat for Claude Code, Codex, OpenCode, Copilot and Antigravity: switch agent or model mid-thread with the context handed over, see each turn's diffs, answer permission prompts with a click, and queue or steer messages while the agent works. Every agent keeps running in its own Herdr terminal.

![Agent Chat](preview.png)

## What you see

A pane or tab with one centered column, top to bottom:

- **Feed**: your prompts as rounded accent-tinted bubbles on the right (up to 560 px wide), replies as full-width Markdown. Thoughts and tool calls fold into one row with an icon, a sentence ("Changed 2 files and ran 1 command"), a count and a chevron. Failures add a red "N failed" badge.
- **Change row**: under a turn's last reply, "Edited 2 files +22 −1" and a chip per file with its own counts.
- **Seam**: where the conversation moved to another agent, a divider with a pill such as `Claude Code · Claude Opus 5.5 → Codex · GPT-6-Luna`, with **Peek** and **Handoff** buttons below it.
- **Prompt rail**: at the right edge, centered vertically, one short line per loaded prompt. The one being read is in the accent color.
- **Composer**: a rounded multi-line box with **Attach**, **Steer** or **Queue**, the model with its effort bars, and the send button. Below it: the agent picker, the folder and the key hints.

Colors come from the active Herdr theme. Body text uses the first installed of Inter, SF Pro Text, Helvetica Neue and Arial; code uses the terminal font.

## How it behaves

- **Agent status**: while working, a live clock runs in the feed and Stop interrupts the agent. When blocked, the live options from the terminal appear above the composer; a click rechecks the menu before any key is sent. When done or idle, the queue sends its next message.
- **New chat**: no terminal exists until the first prompt, which starts the selected agent in the space's folder.
- **Switching agents**: pick a model from another agent and send. The new agent gets your prompt, a digest of the conversation, and the path of a file with the full transcript. If the current agent is working, the switch waits for it, or you can stop it and switch. The replaced terminal is closed after the new agent's first turn, and Peek still shows its history.
- **Sending**: Enter sends and Shift+Enter adds a line. Steer delivers now; Queue waits for the agent to be free and survives a reload.
- **Tab name**: each prompt sent names the tab after its first line. A name you typed yourself is kept.
- **Model control**: opens on the effort slider. The model name opens a searchable list that starts with recent models. Releasing the slider applies model and effort together.
- **Clicks**: a fold row opens its details, a file chip opens that turn's diff over the feed, a rail line jumps to its prompt. Esc closes a diff. Right-click a message for its actions.
- **Scrolling**: the newest turn stays at the bottom. Scrolling up freezes the view, and the "Scroll to end" pill returns to the live end. A pill at the top shows the last prompt when no prompt is in view.
- **Movement**: a reply that lands in one block is revealed in small steps. Nothing is revealed this way while you are scrolled up.
- **Hidden**: a chat that is not on screen stops reading transcripts.

## Built from

- `mods/agent-chat/`: one mod with `"place": "none"`, `layoutBlock` and `focusable`. It needs no layout change: open it with `tab.new` or `pane.split`.
- `main.js` (the view), one transcript reader per agent (`claude-transcript.js`, `codex-transcript.js`, `opencode-transcript.js`, `copilot-transcript.js`, `antigravity-transcript.js`), and `parser.js` for reading the screen.
- `harness-registry.js`, `harness-router.js`, `portable-handoff.js` and `conversation-store.js`: starting agents, switching between them and remembering the conversation.
- `unified-catalog.js` (models and efforts per machine), `change-stats.js` (diffs), `steer.js`, `session-commands.js`, `terminal-gc.js` (ends only terminals the chat itself started).
- Props: `terminal` (pin to one), `followFocused`, `agnostic` (always a new conversation), `demo`, and the inspection props described in `AGENTS.md`.
- `gpui-kit` and `gpui-base` for drawing, including `TextView.markdown`; the `herdr` module for agents, terminals, panes, theme, shared state and `watchFolder`.
- Programs it runs: `hc`, the agents' own command-line tools, `sh`, `sed`, `tail`, `python3`, `sqlite3`, `expect` (images), and `osascript` (image paste on macOS).

## Watch out

- Keep the folder name `agent-chat`: icons and `paste.exp` are loaded by that path.
- Read each agent's own session file first. The terminal screen is only the fallback, and it loses history.
- `hc send` can wrap text in an `<hc>` tag, so native commands such as `/new` must be typed with `hc keys`, and only into an empty prompt.
- Codex, OpenCode and Antigravity keep pointing to the old session until the next turn after a New or Resume.
- New and Resume are not available for Copilot. Other agents, such as Aider, have only the screen view.
- Pasting an image from the clipboard works only on macOS. Picking files works without it.
- The chat has no Chat / Original toggle of its own. The optional `pane-plus` and `tabs-ref` mods from `herdr-tab-actions` add one; without them nothing breaks.
- File chips open a full file in the optional `file-editor` mod. Diffs need no other mod.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/agent-chat` passes.
- `herdr-app do tab.new --name "Agent Chat" --mod agent-chat --props '{"demo":"preview"}'` shows the conversation in `preview.png`, and adding `"open":"diff"` opens a diff over it.
- A new chat starts the selected agent on the first prompt, and its reply appears in the feed.
- Picking a model from another agent and sending a prompt adds a seam, and the new agent knows what was discussed.
- A permission prompt shows its options above the composer, and clicking one answers it.
- A message queued during a turn is sent when the turn ends.
- `herdr-app status` reports no errors from the mod.
