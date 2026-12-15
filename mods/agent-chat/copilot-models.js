// Copilot's model list, read from its own `/model` picker.
//
// Copilot has no command that prints the catalogue, so the chat opens the
// picker, reads the rows and closes it. Rows look like
// "  Claude Sonnet 5.5 ✓      200K       Medium    ┃".

/** Section titles in the picker that hold models the plan cannot use. */
const UNAVAILABLE = /^Unavailable models$/;
const ROW = /^[\s❯]*(\S.*?)\s{2,}(\S+)\s{2,}(\S.*?)\s*┃?\s*$/;

/** "GPT-6 Luna" → "gpt-6-luna", the id `/model <id>` takes. */
export function copilotModelId(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

/** @returns {Array<{id: string, label: string}>} usable models, in picker order */
export function parseCopilotPicker(text) {
  const models = [];
  let section = "";
  let inList = false;
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\s*┃\s*$/, "");
    if (/^\s*Context\s+Reasoning\b/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const title = line.trim();
    if (!title) continue;
    if (/^(Recent|Recommended|New|Other|Unavailable) models$/.test(title)) {
      section = title;
      continue;
    }
    if (UNAVAILABLE.test(section)) break;
    const m = ROW.exec(line);
    if (!m) continue;
    const label = m[1].replace(/\s*\((default)\)|\s*[*✓]+/g, "").trim();
    if (!label || models.some((x) => x.label === label)) continue;
    models.push({ id: copilotModelId(label), label });
  }
  return models;
}
