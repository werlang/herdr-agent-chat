// A fixed conversation that exercises every element the chat can draw, for
// looking at the UI without a live agent:
//
//   herdr-app do tab.new --name "Chat demo" --mod agent-chat --props '{"demo":"opencode"}'
//   herdr-app do tab.new --name "Chat demo" --mod agent-chat --props '{"demo":"claude"}'
//
// Pure data: no `herdr` import, so tests can run it under plain Node. The
// items go through the real `itemsToBlocks`, so the demo shows what a live
// session would.
import { itemsToBlocks } from "./transcript-blocks.js";

/** Markdown covering headings, inline styles, lists, a table, quotes, code and rules. */
const SHOWCASE_RAW = `# Heading 1
## Heading 2
### Heading 3

A normal paragraph with **bold**, *italic*, ***both***, ~~strikethrough~~, \`inline code\` and a [link](https://github.com/stablyai/orca). This sentence is deliberately long, so it has to wrap across several lines and show the line height, the measure of the column and the rhythm of a paragraph in a chat feed.

A second paragraph straight after the first, to judge the space between paragraphs.

- Unordered item one
- Unordered item two with \`code\` inside
  - Nested item A
  - Nested item B
    - Third level
- Unordered item three

1. Ordered first
2. Ordered second
   1. Nested ordered
   2. Nested ordered again
3. Ordered third

@@SPLIT@@- [x] A finished task
- [ ] An open task

| Element | Status | Notes |
|:--------|:------:|------:|
| Tables | ok | left, centre and right alignment |
| Lists | ok | nested three deep |
| Code | \`ok\` | inline code in a cell |

> A blockquote with *emphasis* in it.
>
> > A quote nested inside it.

\`\`\`js
// A fenced block with a long line, to see wrapping or scrolling
export function greet(name) {
  const line = \`Hello, \${name}! This line is long enough that it has to wrap or scroll inside the block.\`;
  return line;
}
\`\`\`

\`\`\`diff
- removed line
+ added line
\`\`\`

---

A last paragraph after a horizontal rule.`;


/** Awkward but common: wide tables, long unbroken text, deep headings, code inside lists and quotes. */
export const EDGE_MARKDOWN = `#### Heading 4
##### Heading 5
###### Heading 6

A very long unbroken string: https://example.com/a/really/long/path/that/keeps/going/and/going/and/going/and/going/until/it/must/wrap/or/clip?query=value&another=value&more=stuff and \`an_extremely_long_inline_code_identifier_that_has_no_spaces_to_break_on_at_all_1234567890\` end.

| Column A | Column B | Column C | Column D | Column E | Column F |
|---|---|---|---|---|---|
| A short cell | A much longer cell with several words that will need to wrap inside the column | \`code\` | **bold** | 12345 | the last column also has quite a lot of text in it |
| x | y | z | w | v | u |

5. A list that starts at five
6. Second item

- A list item with a paragraph and code inside

  A second paragraph inside the same item.

  \`\`\`sh
  npm test && npm run build
  \`\`\`

- Next item after the code

> A quote that holds code:
>
> \`\`\`js
> const quoted = true;
> \`\`\`

![A local image](preview.png)\n\n![A missing image](/tmp/definitely-not-here.png)

Line one of a hard break  
line two right after it, and an entity: 5 &lt; 6 &amp; 7 &gt; 3.`;

/** Part A: headings, paragraphs, lists. Part B: tasks, table, quote, code, rule. */
export const SHOWCASE_PARTS = SHOWCASE_RAW.split("@@SPLIT@@");
export const SHOWCASE_MARKDOWN = SHOWCASE_PARTS.join("");

/**
 * Items for the demo conversation.
 * @param {"opencode"|"claude"} [style] opencode groups a turn under
 *   "Worked for…"; claude folds runs of tool calls (its items carry no `turn`).
 * @returns {Array<object>}
 */
export function demoItems(style = "opencode", part = null) {
  const showcase =
    part === "a"
      ? SHOWCASE_PARTS[0].trimEnd()
      : part === "b"
        ? SHOWCASE_PARTS[1]
        : part === "short"
          ? "Here is the tour of every element."
          : part === "edge"
            ? EDGE_MARKDOWN
            : SHOWCASE_MARKDOWN;
  const turn = (n) => (style === "opencode" ? { turn: n } : {});
  const worked = style === "opencode" ? { workedMs: 12400 } : {};
  return [
    { type: "user", text: "Show me every kind of element the chat can render." },
    {
      type: "thought",
      text: "**Planning the answer** The user wants a tour of the renderer, so I should read the sources first and then reply with one message that uses every element.",
      status: "done",
      ...turn(2),
      ...worked,
    },
    {
      type: "tool",
      name: "read",
      input: { file_path: "/repo/src/render.js" },
      title: "read · render.js",
      detail: "export function render() {\n  return h('div', null, 'hello');\n}",
      status: "done",
      ...turn(2),
      ...worked,
    },
    {
      type: "tool",
      name: "bash",
      input: { command: "node --test" },
      title: "bash · node --test",
      detail: "✔ renders headings\n✔ renders tables\nℹ pass 2",
      status: "done",
      ...turn(2),
      ...worked,
    },
    {
      type: "tool",
      name: "bash",
      input: { command: "npm run lint" },
      title: "bash · npm run lint",
      detail: "error: unexpected token",
      status: "error",
      ...turn(2),
      ...worked,
    },
    { type: "assistant", text: showcase, seq: 2, ...turn(2) },
    { type: "notice", tone: "info", text: "Model set to Claude Opus 5.5 · high", seq: 3, ...turn(3) },
    { type: "user", text: "And what happens when the provider fails?" },
    {
      type: "assistant",
      text: "Short reply before the failure.",
      seq: 5,
      ...turn(5),
    },
    {
      type: "notice",
      tone: "error",
      text: "Upstream request failed: [overloaded] the server is overloaded; retry shortly",
      seq: 6,
      ...turn(6),
    },
    { type: "notice", tone: "info", text: "Interrupted", seq: 7, ...turn(7) },
  ];
}

/**
 * The README preview: one conversation that starts in Claude Code and carries
 * on in Codex, with a handoff seam between the two.
 */
function previewBlocks() {
  const tool = (name, input, title, detail) => ({ type: "tool", name, input, title, detail, status: "done" });
  const first = itemsToBlocks(
    [
      { type: "user", text: "Add a retry policy to the sync client and cover it with tests." },
      {
        type: "thought",
        text: "**Finding the send path** Every request goes through one call in sync-client.js, so the retry belongs there.",
        status: "done",
      },
      tool(
        "edit",
        {
          file_path: "src/sync-client.js",
          old_string: "export async function sync(request) {\n  return await send(request);\n}",
          new_string:
            "const RETRY = { attempts: 4, backoffMs: 250 };\n\nexport async function sync(request) {\n  return await withRetry(() => send(request), RETRY);\n}\n\nexport async function withRetry(task, { attempts, backoffMs }) {\n  for (let attempt = 1; ; attempt++) {\n    try {\n      return await task();\n    } catch (error) {\n      if (!error.transient || attempt === attempts) throw error;\n      await sleep(backoffMs * 2 ** (attempt - 1));\n    }\n  }\n}",
        },
        "edit · sync-client.js",
        "The file has been updated."
      ),
      tool(
        "edit",
        {
          file_path: "test/sync-client.test.js",
          old_string: "",
          new_string:
            'test("retries a transient failure", async () => {\n  const send = failing({ times: 2 });\n  assert.equal(await withRetry(send, RETRY), "ok");\n});\n\ntest("gives up after the fourth attempt", async () => {\n  await assert.rejects(withRetry(failing({ times: 9 }), RETRY));\n});',
        },
        "edit · sync-client.test.js",
        "The file has been updated."
      ),
      tool("bash", { command: "npm test -- sync-client" }, "bash · npm test -- sync-client", "✔ retries a transient failure\n✔ gives up after the fourth attempt\nℹ pass 12"),
      {
        type: "assistant",
        text: "The sync client now retries **transient failures** up to four times, with backoff. Both new tests pass.",
        seq: 2,
      },
    ],
    false
  );
  const second = itemsToBlocks(
    [
      { type: "user", text: "Now do the same for the upload worker." },
      tool(
        "edit",
        {
          file_path: "src/upload-worker.js",
          old_string: "export const upload = (job) => post(job);",
          new_string:
            'import { withRetry } from "./sync-client.js";\n\nexport const upload = (job) =>\n  withRetry(() => post(job), { attempts: 4, backoffMs: 250 });',
        },
        "edit · upload-worker.js",
        "The file has been updated."
      ),
      tool("bash", { command: "npm test" }, "bash · npm test", "ℹ pass 31"),
      {
        type: "assistant",
        text: "Done. `upload-worker.js` reuses `withRetry` with the same limits:\n\n- [x] Transient errors are retried\n- [x] The last error still reaches the caller\n- [x] All 31 tests pass",
        seq: 4,
      },
    ],
    false
  );
  const seam = {
    type: "seam",
    id: "seam-demo-preview",
    fromHarness: "claude-code",
    fromModel: "Claude Opus 5.5",
    toHarness: "codex",
    toModel: "GPT-6-Luna",
    fromTerminal: "t1",
    handoffPath: "/tmp/herdr-handoff.demo/handoff.md",
    digestPreview:
      "# Handoff context From: Claude Code → Codex · Initial goal: Add a retry policy to the sync client · Edited files: src/sync-client.js, test/sync-client.test.js",
    at: "2026-01-02T03:04:05.000Z",
    generationIndex: 1,
  };
  return [
    ...first.map((block) => ({ ...block, generationIndex: 0 })),
    seam,
    ...second.map((block) => ({ ...block, generationIndex: 1 })),
  ];
}

/**
 * Feed blocks for the demo conversation.
 * @param {"opencode"|"claude"|"preview"} [style]
 * @returns {Array<object>}
 */
export function demoBlocks(style = "opencode", part = null) {
  if (style === "preview") return previewBlocks();
  return itemsToBlocks(demoItems(style, part), false);
}
