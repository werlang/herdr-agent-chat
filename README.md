# Agent Chat for Herdr

**Start in Claude Code. Carry on in Codex. Same conversation.**

Agent Chat is a native chat for the coding agents you already run in [Herdr](https://herdr.dev). It turns Claude Code, Codex, OpenCode, Copilot and Antigravity into one clean conversation, while each agent keeps running in its own real terminal.

![A conversation that starts in Claude Code and continues in Codex](preview.png)

## Install

Paste this into any coding agent running in Herdr:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/werlang/herdr-agent-chat
```

Or do it yourself:

```sh
git clone https://github.com/werlang/herdr-agent-chat.git
cd herdr-agent-chat && ./sync.sh
```

Then open a chat and type your first message:

```sh
herdr-app do tab.new --name "Agent Chat" --mod agent-chat
```

Like it? A ⭐ helps other Herdr users find it.

## Why you'll like it

### Switch agents without starting over

Hit a usage limit, or want a second opinion? Pick a model from another agent and send your next message. Agent Chat starts that agent and hands it a digest of the conversation plus the full transcript, so you don't have to explain everything again. A divider marks the switch, and you can still open the old terminal from it.

### Every model in one picker

Search the models of every supported agent you have installed, jump back to a recent one, and set the reasoning effort with a slider. No slash commands to remember.

![The model picker listing models from Claude Code, OpenCode, Antigravity and Codex](docs/models.png)

### See exactly what changed

Each turn ends with the files it edited and the lines added and removed. Click a file to see that turn's diff on the spot.

![A diff opened over the conversation](docs/diff.png)

### Answer prompts without hunting for the terminal

Permission requests, folder trust and selection menus appear above the message box with the agent's own options. Click one and the agent moves on.

### Keep typing while it works

**Steer** sends your message right away to redirect the agent. **Queue** holds it until the agent is free, and the queue survives a mod reload. **Stop** interrupts the current run.

### Read long sessions comfortably

Thoughts and tool calls fold into one-line summaries. Scroll up and the page stays where you left it while the agent keeps writing. A rail on the right has one mark for each of your prompts: hover to read it, click to jump there.

## Also in the box

- Real Markdown: tables, task lists and code blocks with a Copy button, in your Herdr theme.
- Attach files, or drag them in from Finder or Herdr's file explorer. On a Mac, paste images too.
- Right-click any message to use it, or just the text you selected, as context for your next prompt.
- Start, resume and reload sessions from the message box (New and Resume: every agent below except Copilot).
- **Prepare handoff** asks the agent to write its own handoff and copies it to your clipboard.
- Follow the agent you focus, or pin the chat to one. Sub-agents are in the same list.
- Works with agents on your other Herdr machines.
- Rests while hidden: a chat in a background tab stops reading transcripts.

## Supported agents

| Agent | Conversation | Models and effort | New / Resume |
|:--|:-:|:-:|:-:|
| Claude Code | ✓ | ✓ | ✓ |
| Codex | ✓ | ✓ | ✓ |
| OpenCode | ✓ | ✓ | ✓ |
| Antigravity | ✓ | ✓ | ✓ |
| GitHub Copilot CLI | ✓ | ✓ | – |

Other terminal agents, such as Aider, get a simpler view read from their screen.

## Ways to open it

```sh
# A new conversation in its own tab
herdr-app do tab.new --name "Agent Chat" --mod agent-chat

# Beside the terminal you are in
herdr-app do pane.split --direction right --mod agent-chat

# Beside one specific agent
herdr-app do pane.split --direction right --mod agent-chat --props '{"terminal":"t7"}'

# Just looking: the sample conversation from the screenshot, no agent needed
herdr-app do tab.new --name "Agent Chat" --mod agent-chat --props '{"demo":"preview"}'
```

Want to flip a pane between the chat and the original terminal? Add [herdr-tab-actions](https://github.com/werlang/herdr-tab-actions), which puts an **Original / Chat** toggle in the pane header. It is optional.

## Requirements

- The Herdr desktop app. Developed and tested on version 0.1.21 for macOS.
- At least one supported agent, installed and signed in.
- `python3` to find Codex, Copilot and Antigravity sessions, `sqlite3` to read OpenCode's, and `expect` to send images.

## What it can access

Herdr mods are trusted code, not sandboxed, so here is what this one does:

- **Reads** the agents' own session files and terminal screens, on the machine each agent runs on.
- **Runs** `hc`, the agents' own commands, and small shell and Python helpers.
- **Writes** handoffs and pasted images to private temporary folders, and keeps chat state in Herdr's storage.
- **Sends nothing to a server of its own.** It has no telemetry and no account. Your prompts go to the agent you chose, as they would from its terminal.

## Contributing

Issues and pull requests are welcome. Edit the files in this repo, not Herdr's live folder, then:

```sh
node --test test/*.test.js
./sync.sh
```

[`AGENTS.md`](AGENTS.md) explains how it works inside, and [`RECIPE.md`](RECIPE.md) is the brief for building it from scratch.

## License

MIT © 2026 [Pablo Werlang](https://github.com/werlang). See [`LICENSE`](LICENSE).
