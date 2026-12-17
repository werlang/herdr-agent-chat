# Herdr Agent Chat

A native **Chat UI** inside Herdr for CLI coding agents (Claude Code, Antigravity, OpenCode, Codex, Copilot, Aider, and more), inspired by control planes like T3 Code.

Instead of keeping agent sessions confined to raw terminal buffers, `agent-chat` renders the conversation as a structured, visual feed inside any Herdr pane or tab, with live status indicators, tool execution cards, quick-approval buttons, and a chat input bar that sends prompts directly back into the running agent.

![Herdr Agent Chat](preview.png)

## Features

- **Native Herdr GPU UI**: Renders through GPUI (`gpui-kit` / `gpui-base`) directly inside the Herdr desktop window—no external web view or browser required.
- **Agent Switcher & Follow Mode**:
  - **Agent Picker Dropdown**: Switch between any active agent or sub-agent in the current space or across all spaces, or spawn a new agent directly from the header.
  - **Follow Focused Agent**: Automatically switches the chat feed to follow whichever agent terminal you focus in Herdr, or pins to a specific terminal when selected manually.
  - **Context Pills & Terminal Controls**: Displays git branch (`git.branch()`) and working directory badges, plus one-click **Peek** (`pane.peek`) and **Focus** (`terminal.focus`) buttons.
- **View Mode Toggle (Chat vs. Original View)**: One-click segmented toggle in the header to switch instantly between the visual **Chat** feed and the **Original** terminal stream (with line counter, monospace stream view, and one-click full copy), while retaining the shared status badges and interactive prompt input.
- **Structured Chat Feed**:
  - **User Messages**: Highlighted conversational bubbles for prompt turns.
  - **Collapsible Thinking Cards**: Expandable reasoning blocks showing model contemplation steps and timing.
  - **Collapsible Tool & Tool-Group Cards**: Groups consecutive tool calls into compact expandable cards with monospace output inspection. The header says what the run did ("Read 3 files and ran 2 commands") and switches to the present tense while a call is running ("Running 1 command"), with an icon per kind: read, list, edit, command, code search, web, agent, plan.
  - **Change Summary**: A turn that edited files ends with "Edited 3 files +42 −7" and per-file line counts on each file chip. Click a chip to see what the turn did to that file as a diff.
  - **Paced Replies**: A reply that lands as a whole block types out over about a second instead of appearing at once.
  - **Native Markdown Assistant Responses**: Renders full Markdown (`TextView.markdown`) with selectable text, lists, tables and syntax-framed code blocks, adapting to your active Herdr theme. Right-clicking any message opens an actions menu with **Copy agent reference** (the hc line of the connected agent) and **Use selection/block as context** (adds a removable context chip above the draft, using the selection when one is active); each code block also has its own **Copy** button.
- **Smart Scrollback Caching**: Preserves earlier conversation turns in memory even when `hc read` switches to screen-only snapshots while the agent is actively `working`.
- **Sticky Tail Scroll**: The feed is a reversed scroll column, so the newest turn sits at the bottom and follows streaming text natively. Scrolling up freezes the reading window so new turns do not move it; "Scroll to end" returns to the live tail, and "Load earlier messages" pages older turns in. Only a bounded window of rows is built, so a long session stays cheap. When the feed contains no visible user message, a sticky pill shows the most recent prompt above the viewport. Click it to jump to that prompt. A rail at the right edge has one line per prompt: the one you are reading is highlighted as you scroll, resting on a line shows its prompt, and clicking jumps to it.
- **Instant, Cheap Updates**: Transcripts are followed by byte offset, and a local transcript's folder is watched, so a new message shows up at once and an idle session costs no reads.
- **Idle When Hidden**: Pauses transcript and SQLite polling while the chat pane is in another tab, settled, or behind a zoomed sibling, so switching back to the terminal no longer leaves the TUI doing background work.
- **Live Status & Sub-Agent Strip**: Shows active states (`Working` with spinner, `Needs you` badge, `Done`, `Error`, or `Idle`) and a sub-agent pill strip for jumping into spawned worker terminals.
- **Quick Approvals**: Folder trust, permissions, and other keyboard selection menus appear above the composer with the terminal's real options and current selection. The mod checks the live screen for every provider, even when the transcript already has messages or the terminal has yet to report a blocked status. Simple `[y/N]` prompts use quick approval keys.
- **Antigravity quota errors**: A quota failure on the current terminal screen appears in the feed with the reset time. Approval buttons stay hidden while that failure is current, even if the reported status is still `blocked`.
- **Antigravity orchestrator**: The composer and model picker show the selected orchestrator preset, such as `Orchestrator (Neon)`, while its planner and executor work.
- **Two-Way Prompt Input & Stop Control**: A multi-line composer at the bottom delivers prompts via `hc send <terminal>` (Enter sends, Shift+Enter inserts a line break). A muted bubble appears as soon as sending starts and gives way to the recorded message when the terminal confirms it. The **Stop** button (`hc interrupt <terminal>`) interrupts the agent while it is working.
- **Queue & Steer**: Queue saves pending messages and their attachment paths for the same terminal across mod reloads, and sends them in order when the agent is idle. If the mod reloads during a send, the entry shows **Check terminal** so you can confirm delivery before editing or resending.
- **Prepare Handoff**: Choose **Prepare handoff** from the chat menu or context menu. A spinning toast appears while the current agent writes the handoff; once ready, the handoff is copied to your clipboard and a confirmation toast is shown.
- **File Context**: Drag a file from the File Explorer or Finder into the chat, or right-click a file in the Explorer and choose **Add to chat context**. The draft shows a removable filename chip. On send, the context includes the path so an agent on the same machine can open it.
- **File Attachments**: Click **Attach** to pick files or paste images from the clipboard. Remove any file from the draft with its × button. Images attach to the prompt, and other files are shared as paths the agent can read. If delivery fails, the draft returns with its attachments.
- **New, Resume & Reload**: The session menu runs the agent's own `/new` and `/resume` (Claude Code, Codex, OpenCode, Antigravity). Resume opens the agent's native session picker over the chat, and the feed then follows the session you chose. Reload re-reads the current conversation from the agent and returns to the live tail, keeping the session, the draft and the queue. New and Resume are unavailable while the agent is working or waiting on a prompt, and a draft in the terminal is never sent.
- **Real Model Picker**: A compact popover on the model trigger opens on a reasoning-effort slider; the model name opens the searchable model list. With no search query, the list starts with a **Recent** section of the latest harness/model pairs you used, each showing its harness and model; picking one restores that model with its last-used effort. Picking a model stages it and returns to the slider, and releasing the slider applies the model and effort together (or just the effort when no model was staged). A harness switch appears in the feed as `Harness · Model → Harness · Model`. Claude Code lists its models and effort levels; OpenCode's catalogue comes from its own server (`/api/model`), grouped by provider, and switching calls `POST /api/session/<id>/model` instead of asking you to switch to the terminal. Before the first prompt, it creates a session with the chosen model and reopens OpenCode on it in the same terminal. Codex lists models and reasoning levels from its app server. On Codex CLI 0.164.0 or newer, Agent Chat switches models with `/model <model> --reasoning=<level>` and changes effort alone with `/model --reasoning=<level>`. Older versions open the native `/model` menu. The model control and the agent picker float above the composer, so opening them never shifts the conversation.

## Requirements

- Herdr desktop app 0.1.18 or later with `herdr-core` (`hc`).

## Usage

### Split beside an agent terminal
To open side-by-side with your active terminal:
```sh
herdr-app do pane.split --direction right --mod agent-chat
```

Or targeting a specific terminal:
```sh
herdr-app do pane.split --direction right --mod agent-chat --props '{"terminal":"t7"}'
```

### Open as a new tab
```sh
herdr-app do tab.new --name "Agent Chat" --mod agent-chat
```

### Preview the chat without an agent
```sh
herdr-app do tab.new --name "Agent Chat" --mod agent-chat --props '{"demo":"preview"}'
```

The `preview` demo is the conversation shown in `preview.png`: a worked tool section, collapsible thinking, a checklist, a table, a copyable code block, changed-file chips, and a second turn. Use `{"demo":"opencode"}` for the longer tour of every element.

## Install

Sync `mods/agent-chat` into `~/.config/herdr-app/mods/`:

```sh
./sync.sh
```

Then verify the mod:
```sh
herdr-app check ~/.config/herdr-app/mods/agent-chat
```

## Publish

This repo is an app-mod repository. To publish to `herdr.dev/mods`:

1. Keep `mods/agent-chat/` at the root.
2. Keep `RECIPE.md` and `preview.png`.
3. Add the GitHub topic `herdr-mod`:
   ```sh
   gh repo edit --add-topic herdr-mod
   ```
4. Make the repository public.

## License

MIT © 2026 [Pablo Werlang](https://github.com/werlang). See [`LICENSE`](LICENSE).
