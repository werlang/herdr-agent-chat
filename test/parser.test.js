import assert from "node:assert";
import { parseConversation, stripAnsi, terminalQuotaFailure, screenAwaitsChoice, parseScreenChoice, resolveReportedStatus, stripSidePanel } from "../mods/agent-chat/parser.js";

// Test 1: stripAnsi
const ansiText = "\x1b[32mHello\x1b[0m \x1b[1mWorld\x1b[0m\r\n";
assert.strictEqual(stripAnsi(ansiText), "Hello World\n");

// Test 2: Startup banner & bottom chrome stripping
const sampleBannerAndChrome = `
      ▄▀▀▄        Antigravity CLI 1.4.12
     ▀▀▀▀▀▀       user@example.com (Google AI Pro)
    ▀▀▀▀▀▀▀▀      Gemini 3.8 Flash (High)
   ▄▀▀    ▀▀▄     ~/Documents/Workspaces/herdr/herdr-agent-chat
  ▄▀▀      ▀▀▄

────────────────────────────────────────────────────────────
> what is the status?
  Can you check it?

○ Thought for 3.2s (Checking repository health...)
● Explored 1 file (README.md)
● Ran 2 commands (git status · npm test)
⎿ exit 0
… 5 more actions …

Here is the current status:
- All tests passing
- Working directory clean

\`\`\`sh
git status
# clean
\`\`\`

─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
>
─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
esc to cancel                                                                          Gemini 3.8 Flash · high
`;

const blocks = parseConversation(sampleBannerAndChrome);
console.log("Parsed blocks count:", blocks.length);
blocks.forEach((b, i) => console.log(`  [${i}] ${b.type}:`, b.title || b.header || b.text?.slice(0, 40)));

assert.strictEqual(blocks[0].type, "user");
assert.ok(blocks[0].text.includes("what is the status?"));
assert.ok(blocks[0].text.includes("Can you check it?"));

assert.strictEqual(blocks[1].type, "thought");
assert.strictEqual(blocks[1].duration, "3.2s");
assert.strictEqual(blocks[1].summary, "Checking repository health...");

assert.strictEqual(blocks[2].type, "tool_group");
assert.strictEqual(blocks[2].count, 3);
assert.strictEqual(blocks[2].tools[0].title, "Explored 1 file (README.md)");
assert.strictEqual(blocks[2].tools[1].title, "Ran 2 commands (git status · npm test)");
assert.ok(blocks[2].tools[1].detail.includes("⎿ exit 0"));

assert.strictEqual(blocks[3].type, "assistant");
assert.ok(blocks[3].text.includes("Here is the current status:"));
assert.ok(blocks[3].text.includes("```sh"));
assert.ok(!blocks[3].text.includes("esc to cancel"));
assert.ok(!blocks[3].text.includes("Gemini 3.8 Flash"));

// Test 3: Multi-turn conversation
const multiTurn = `
> turn 1 question

○ Thought for 1s
● Ran 1 command
Answer 1

────────────────────────────────────────────────────────────
> turn 2 question

○ Thought for 2s
Answer 2
`;

const multiBlocks = parseConversation(multiTurn);
assert.strictEqual(multiBlocks.length, 7);
assert.strictEqual(multiBlocks[0].type, "user");
assert.strictEqual(multiBlocks[0].text, "turn 1 question");
assert.strictEqual(multiBlocks[1].type, "thought");
assert.strictEqual(multiBlocks[2].type, "tool");
assert.strictEqual(multiBlocks[3].type, "assistant");
assert.strictEqual(multiBlocks[3].text, "Answer 1");
assert.strictEqual(multiBlocks[4].type, "user");
assert.strictEqual(multiBlocks[4].text, "turn 2 question");
assert.strictEqual(multiBlocks[5].type, "thought");
assert.strictEqual(multiBlocks[6].type, "assistant");
assert.strictEqual(multiBlocks[6].text, "Answer 2");

// Test 4: Thought with nested parentheses in summary
const thoughtWithParens = `
> test question
○ Thought for 2m 24s (Checking for required files (e.g. foo(bar))...)
Answer
`;
const thoughtBlocks = parseConversation(thoughtWithParens);
assert.strictEqual(thoughtBlocks[1].type, "thought");
assert.strictEqual(thoughtBlocks[1].duration, "2m 24s");
assert.strictEqual(thoughtBlocks[1].summary, "Checking for required files (e.g. foo(bar))...");
assert.strictEqual(thoughtBlocks[1].text, "Checking for required files (e.g. foo(bar))...");

console.log("All parser unit tests passed successfully!");


// Claude Code's welcome screen (no transcript yet) is all chrome: the logo,
// the input placeholder, the effort hint and the mode footer.
const claudeWelcome = ` ▐▛███▛█   Claude Code v2.1.319
▝▜██████▀  Opus 5.5 with medium effort · Claude Pro
 ▝▝   ▝▝   ~/Documents/Workspaces/herdr/herdr-agent-chat


                                                       ◐ medium · /effort
────────────────────────────────────────
❯ Try "fix typecheck errors"
────────────────────────────────────────

  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;
assert.deepStrictEqual(parseConversation(claudeWelcome), []);
console.log("Claude welcome screen parses to no turns.");

// Harness warnings, errors, and footer chrome are separated from assistant prose.
const harnessScreen = `
> run check
Here is the answer.
⚠ 5h limit: 45% left · resets at 15:53 · /status
✻ Worked for 53s · done 3:28 PM
✔ Update installed · /restart to apply
⚠ 3 warnings · f2 to view
› Ask Codex to do anything
`;
const harnessBlocks = parseConversation(harnessScreen);
assert.deepStrictEqual(
  harnessBlocks.map((b) => ({ type: b.type, tone: b.tone, text: b.text })),
  [
    { type: "user", tone: undefined, text: "run check" },
    { type: "assistant", tone: undefined, text: "Here is the answer." },
    { type: "notice", tone: "warning", text: "5h limit: 45% left · resets at 15:53 · /status" },
  ]
);

// Antigravity reports the quota failure above its idle composer.
const quotaMessage = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 45h21m6s.";
const quotaNotice = `⚠ ${quotaMessage}
Error ID: 7afc59bc-7467-43c5-a347-a428b8e62ba2-26`;
const agyQuotaScreen = `
> sim
● Ran 3 commands

${quotaNotice}

────────────────
>
────────────────
? for shortcuts     auto · Claude Sonnet 5.5 · medium`;
assert.strictEqual(terminalQuotaFailure(agyQuotaScreen)?.text, quotaMessage);
assert.strictEqual(
  terminalQuotaFailure(agyQuotaScreen.replace("increase your limits.", "increase your\n  limits."))?.text,
  quotaMessage
);
assert.deepStrictEqual(parseConversation(agyQuotaScreen).slice(-1), [
  { type: "notice", tone: "error", text: quotaMessage },
]);
assert.strictEqual(terminalQuotaFailure(`${agyQuotaScreen}

Allow this command?
  1. Allow once
  2. Deny
Esc to cancel`), null);
assert.strictEqual(terminalQuotaFailure(agyQuotaScreen.replace("\n>\n", "\n> new request\n")), null);

// Codex reports its usage limit failure above its idle composer.
const codexQuotaMessage =
  "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 2:20 AM.";
const codexQuotaScreen = `
  + Show details

■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to
purchase more credits or try again at 2:20 AM.

› Ask Codex to do anything

  GPT-6.2-Sol medium · /home/workspaces/gladcode2 · Revisar WP1 adversário · Main [default]
  ← for agents · ? for shortcuts                                           ⚠ 9 warnings · f2 to view`;
assert.strictEqual(terminalQuotaFailure(codexQuotaScreen)?.text, codexQuotaMessage);
assert.strictEqual(
  terminalQuotaFailure(
    codexQuotaScreen.replace(
      "\n› Ask Codex to do anything",
      "\n⚠ Heads up, you have less than 10% of your weekly limit left. Run /status for a breakdown.\n\n› Ask Codex to do anything"
    )
  )?.text,
  codexQuotaMessage
);
assert.strictEqual(
  terminalQuotaFailure(`${codexQuotaScreen}

Allow this command?
  1. Allow once
  2. Deny
Esc to cancel`),
  null
);
assert.strictEqual(
  terminalQuotaFailure(codexQuotaScreen.replace("› Ask Codex to do anything", "› new request")),
  null
);

// screenAwaitsChoice: key-press prompts vs. a prose question at an idle composer
{
  const proseQuestion = [
    "Quer que eu implemente esse dashboard (24h / 7d / 30d) e salve seu plans.json?",
    "1 artifact · /artifact to review",
    "──────────────",
    ">",
    "──────────────",
    "? for shortcuts            auto · Gemini 4 Neon · medium",
  ].join("\n");
  assert.equal(screenAwaitsChoice(proseQuestion), false);

  const claudeDialog = [
    "│ Bash command",
    "│   rm -rf build",
    "│ Do you want to proceed?",
    "│ ❯ 1. Yes",
    "│   2. Yes, and don't ask again",
    "│   3. No, and tell Claude what to do differently (esc)",
  ].join("\n");
  assert.equal(screenAwaitsChoice(claudeDialog), true);
  assert.equal(screenAwaitsChoice("Overwrite file? (y/n)"), true);
  assert.equal(screenAwaitsChoice("› 1. Yes, proceed\n  2. No"), true);

  // resolveReportedStatus: a reported `blocked` at an idle composer, with no
  // dialog and no pending question, is a finished turn — nothing is asking
  // for a key press. Real dialogs and transcript questions stay blocked.
  assert.equal(resolveReportedStatus("blocked", proseQuestion), "done");
  assert.equal(resolveReportedStatus("blocked", proseQuestion, true), "blocked");
  assert.equal(resolveReportedStatus("blocked", claudeDialog), "blocked");
  assert.equal(resolveReportedStatus("blocked", "Overwrite file? (y/n)"), "blocked");
  assert.equal(resolveReportedStatus("blocked", ""), "blocked");
  assert.equal(resolveReportedStatus("working", proseQuestion), "working");
  assert.equal(resolveReportedStatus("blocked", "❯ Try \"fix the tests\"\n⏵⏵ auto mode on"), "done");
  assert.equal(resolveReportedStatus("blocked", "› Ask Codex to do anything\ntab agents · ctrl+p commands"), "done");
  assert.equal(resolveReportedStatus("blocked", `1. Approve the plan\n2. Reject the plan\n${proseQuestion}`), "done");
  assert.equal(resolveReportedStatus("blocked", proseQuestion.replace("1 artifact · /artifact to review", "Approve plan")), "done");
  assert.equal(resolveReportedStatus("blocked", ">\nPress Enter to continue or Escape to cancel"), "blocked");
  assert.equal(resolveReportedStatus("blocked", `${proseQuestion}\nOverwrite file? (y/n)`), "blocked");
}

// parseScreenChoice: Claude's folder-trust prompt has unnumbered options and
// "No, exit" highlighted by default.
{
  const trust = [
    "────────────────────────────────────────",
    " Accessing workspace:",
    "",
    " /tmp/new-folder",
    "",
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known",
    " open source project, or work from your team).",
    "",
    " ❯ No, exit",
    "   Yes, I trust this folder",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
  const c = parseScreenChoice(trust);
  assert.equal(c.title, "Accessing workspace:");
  assert.deepEqual(c.options.map((o) => o.label), ["No, exit", "Yes, I trust this folder"]);
  assert.equal(c.selected, 0);
  assert.equal(c.body[1], "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team).");

  const numbered = parseScreenChoice("│ Do you want to proceed?\n│   1. Yes\n│ ❯ 2. No, and tell Claude\n");
  assert.deepEqual(numbered.options.map((o) => o.label), ["Yes", "No, and tell Claude"]);
  assert.equal(numbered.selected, 1);
  assert.equal(numbered.title, "Do you want to proceed?");

  // The composer's own "❯ typed text" prompt is not a menu.
  assert.equal(parseScreenChoice("────\n❯ hello there\n────\n  ? for shortcuts"), null);
}

// parseScreenChoice: Antigravity (`>` highlight) and Codex (`›` numbered) trust prompts.
{
  const agy = [
    "Accessing workspace:",
    "",
    "/tmp/new-folder",
    "",
    "Do you trust the contents of this project?",
    "",
    "> Yes, I trust this folder",
    "  No, exit",
    "",
    "  ↑/↓ Navigate · enter Confirm",
    "                                        auto · Claude Sonnet 5.5 · low",
  ].join("\n");
  const a = parseScreenChoice(agy);
  assert.deepEqual(a.options.map((o) => o.label), ["Yes, I trust this folder", "No, exit"]);
  assert.equal(a.body[1], "Do you trust the contents of this project?");

  const codex = [
    "  Folder access",
    "  /tmp/new-folder",
    "",
    "  Trust this folder? Codex can read, edit, and run files here.",
    "",
    "› 1. Trust and continue",
    "  2. Back to Agent Command Center",
    "",
    "  enter continue · esc back",
  ].join("\n");
  const c = parseScreenChoice(codex);
  assert.equal(c.title, "Folder access");
  assert.deepEqual(c.options.map((o) => o.label), ["Trust and continue", "Back to Agent Command Center"]);

  // The live Codex dialog can follow existing terminal history in the same pane.
  const history = "› Show my current branch\n\nOn branch main.";
  const liveTrust = [
    history,
    "",
    "  Folder access",
    "  /tmp/new-folder",
    "",
    "  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.",
    "  Folder settings can run code automatically, even without a model request.",
    "",
    "  1. Trust and continue",
    "› 2. Back to Agent Command Center",
    "",
    "  enter continue · esc back",
  ].join("\n");
  assert.equal(parseScreenChoice(liveTrust).title, "Folder access");
  assert.equal(parseScreenChoice(liveTrust).selected, 1);
  assert.deepEqual(parseConversation(liveTrust), parseConversation(history));
  assert.equal(parseScreenChoice(liveTrust + "\n\n› Ask Codex to do anything"), null);

  // Confirmed keyboard menus are provider-independent. Ordinary wrapped prose
  // at the bottom of a screen is not enough evidence to override agent status.
  assert.ok(parseScreenChoice(agy, { requireConfirmation: true }));
  assert.equal(parseScreenChoice("> what is the status?\n  Can you check it?", { requireConfirmation: true }), null);

  // An earlier Antigravity user turn ("> ..." plus a wrapped line) is not a menu.
  const oldTurn = [
    "> what is the status?",
    "  Can you check it?",
    "",
    "Everything is green.",
    "",
    "────────────",
    ">",
    "────────────",
    "? for shortcuts",
  ].join("\n");
  assert.equal(parseScreenChoice(oldTurn), null);

  // Antigravity startup banner + "> /model" + "└ Model already set..." above an idle composer is not a menu.
  const agyModelSwitch = [
    "  ▄▄▄  Antigravity CLI 1.5.18",
    "  ▀▀▀  pswerlang@gmail.com (Google AI Pro)",
    "       Orchestrator (Neon)",
    "       ~/workspaces/node-aec",
    "",
    "> /model",
    "  └ Model already set to Orchestrator (Neon)",
    "",
    "────────────",
    ">",
    "────────────",
    "? for shortcuts",
  ].join("\n");
  assert.equal(parseScreenChoice(agyModelSwitch), null);

  // Tree-connector output lines are not menu options even without an idle composer below.
  assert.equal(
    parseScreenChoice("> /model\n  └ Model already set to Orchestrator (Neon)"),
    null
  );

  // A 2-line wrapped user prompt directly above an idle composer is not a menu.
  const wrappedPrompt = [
    "> first line",
    "  second line",
    "",
    "────────────",
    ">",
    "────────────",
    "? for shortcuts",
  ].join("\n");
  assert.equal(parseScreenChoice(wrappedPrompt), null);

  // Antigravity Question menu with long options that soft-wrap to column 0.
  const agyQuestion = [
    "Question",
    "────────────────────────────────────────────────────────────────────────",
    "",
    "Question 1/2: Como deve funcionar essa área de trabalho compartilhada em /coordenacao?",
    "",
    "> 1. (Recommended) Área única unificada: um único semestre (ex: 2027/1) com todos os cursos (INF, TSI, ECA...), disciplinas e áreas",
    "juntos, usando o filtro de Curso/Turma/Área para navegar – sem seletor de coordenação no topo.",
    "  2. Manter separado por coordenação: continuar com o seletor de coordenação no topo (cada uma com seus semestres/disciplinas/áreas),",
    "mas liberar todas as coordenações para todos os coordenadores.",
    "  3. Write-in...",
    "",
    " ↑/↓ Navigate · → Next · enter Select · esc Skip",
    "esc to cancel                                          auto · Gemini Neon · medium · ⚑ 1 needs you · alt+[ agents",
  ].join("\n");
  const q1 = parseScreenChoice(agyQuestion);
  assert.ok(q1);
  assert.equal(q1.title, "Question 1/2: Como deve funcionar essa área de trabalho compartilhada em /coordenacao?");
  assert.equal(q1.selected, 0);
  assert.equal(q1.confirmed, true);
  assert.deepEqual(q1.options.map((o) => o.label), [
    "(Recommended) Área única unificada: um único semestre (ex: 2027/1) com todos os cursos (INF, TSI, ECA...), disciplinas e áreas juntos, usando o filtro de Curso/Turma/Área para navegar – sem seletor de coordenação no topo.",
    "Manter separado por coordenação: continuar com o seletor de coordenação no topo (cada uma com seus semestres/disciplinas/áreas), mas liberar todas as coordenações para todos os coordenadores.",
    "Write-in...",
  ]);

  // Same menu with option 2 selected: walking up must cross option 1's wrapped line.
  const agyQuestion2 = agyQuestion
    .replace("> 1. ", "  1. ")
    .replace("  2. ", "> 2. ");
  const q2 = parseScreenChoice(agyQuestion2);
  assert.ok(q2);
  assert.equal(q2.selected, 1);
  assert.equal(q2.options.length, 3);
}

// Test: Copilot's startup boxes and composer chrome never reach the feed.
// The screen fallback (used whenever no transcript owns the pane) must drop
// the hero/promo boxes, the ╻▄▄/┃/╹▀▀ input box and the /help footer.
{
  const copilotScreen = [
    "  Current   Sessions   Issues   Pull requests   Gists",
    "",
    "╭──────────────────────────────────────────────╮",
    "│  ╭─╮╭─╮                             │  Getting started        │",
    "│  █ ▘▝ █  Copilot v1.0.115 uses AI.  │  /init — Initialize …   │",
    "├──────────────────────────────────────────────┤",
    "│ Discover Copilot Fusion                      │",
    "│ Get 30% off Copilot Fusion usage             │",
    "╰──────────────────────────────────────────────╯",
    "",
    " ● Folder /Users/pablowerlang/workspaces/ifsul/zelador has been added to trusted folders.",
    "",
    " ● Model changed from GitHub Copilot • GPT-5.6 Luna (xhigh) to Copilot Fusion for this session",
    "",
    "~/workspaces/ifsul/zelador [⎇ main*]  Run on: This computer ctrl+e change environment",
    "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
    "┃ /permissions",
    "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    " Interactive · Assisted Permissions · /help show help    Copilot Fusion",
  ].join("\n");
  const copilotBlocks = parseConversation(copilotScreen);
  const feedText = copilotBlocks.map((b) => b.text || b.title || "").join("\n");
  assert.ok(!feedText.includes("Discover Copilot Fusion"), feedText);
  assert.ok(!feedText.includes("Getting started"), feedText);
  assert.ok(!/[╭╰╮╯├┤│╻╹]/.test(feedText), feedText);
  assert.ok(!feedText.includes("▄▄"), feedText);
  assert.ok(!feedText.includes("/help show help"), feedText);
  assert.ok(!feedText.includes("ctrl+e change environment"), feedText);
  assert.ok(feedText.includes("trusted folders"), feedText);
}

// Claude Code's side panel (file previews) right of a │ divider stays out of
// the menu, its heading and the conversation.
{
  const screen = "  Ran 5 shell commands                                                  │ 19 +- `internalId` on normalized courses\n                                                                        │    +is for queries only.\n⏺ Os dados do EduPage estão disponíveis (53 turmas). Agora leio:        │ 20  - A discipline is `complete` when\n                                                                        │\n─────────────────────────────────────────────────────────               │──────────────────────────────\n ☐ Outros campos  ☐ Conjunta  ✔ Submit  →                               │AGENTS.md                [ ask ]\n                                                                        │──────────────────────────────\nHoje a disciplina também tem código e matriz. O que faço com eles?      │ 38  - Development stack: `docker\n                                                                        │ 40  - Playwright sidecar: `docker\n❯ 1. Remover de tudo (Recomendado)                                      │ 41 -- API DB migrations: `docker\n  2. Só esconder do formulário                                          │\n  3. Type something else                                                │\n                                                                        │\nEnter to select · ↑/↓ to navigate · Esc to cancel                       │";
  const choice = parseScreenChoice(screen);
  assert.deepStrictEqual(choice.options.map((o) => o.label), [
    "Remover de tudo (Recomendado)",
    "Só esconder do formulário",
    "Type something else",
  ]);
  assert.strictEqual(choice.title, "☐ Outros campos  ☐ Conjunta  ✔ Submit  →");
  assert.deepStrictEqual(choice.body, ["Hoje a disciplina também tem código e matriz. O que faço com eles?"]);
  assert.strictEqual(choice.confirmed, true);
  assert.ok(screenAwaitsChoice(screen));
  const lines = stripSidePanel(screen.split("\n"));
  assert.ok(lines.every((line) => !line.includes("│")));
  assert.strictEqual(lines.length, screen.split("\n").length);
  // A screen with no divider is left as it is.
  const plain = ["❯ 1. Yes", "  2. No"];
  assert.strictEqual(stripSidePanel(plain), plain);
}
