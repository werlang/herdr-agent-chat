// Attachments stay in the draft until sent. The draft holds numbered markers,
// and only attachments whose markers survive editing are delivered.

const MARKER = /\[(?:Image|File) #(\d+)\]/g;

/** Saves the clipboard image to argv 1, or prints the path of a copied image file. */
export const CLIPBOARD_SCRIPT = `on run argv
try
set f to POSIX path of (the clipboard as «class furl»)
if f ends with ".png" or f ends with ".jpg" or f ends with ".jpeg" or f ends with ".gif" or f ends with ".webp" then return f
on error
set d to the clipboard as «class PNGf»
set h to open for access POSIX file (item 1 of argv) with write permission
write d to h
close access h
return item 1 of argv
end try
error "The copied file is not an image"
end run`;

/** Marker text stored in the draft for a staged attachment. */
export const attachmentMarker = (n, kind) => `[${kind} #${n}]`;

/** Lowest number no staged attachment uses. */
export function nextAttachmentNumber(attachments) {
  let n = 1;
  while (attachments.has(n)) n++;
  return n;
}

/** Numbers of staged attachments still in the text, in order, once each. */
export function attachmentsIn(text, attachments) {
  return splitMessage(text, attachments).flatMap((part) => part.attachment ? [part.attachment] : []);
}

/** Text without the given attachment's marker. */
export function removeAttachmentMarker(text, n, kind) {
  const marker = attachmentMarker(n, kind);
  return String(text || "").replaceAll(`${marker} `, "").replaceAll(marker, "");
}

/** Text and attachments in writing order. A repeated marker attaches once. */
export function splitMessage(text, attachments) {
  const parts = [];
  const seen = new Set();
  let at = 0;
  const addText = (s) => s && parts.push({ text: s });
  text = String(text || "");
  for (const m of text.matchAll(MARKER)) {
    const n = Number(m[1]);
    const entry = attachments.get(n);
    if (!entry || m[0] !== attachmentMarker(n, entry.kind)) continue;
    addText(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (!seen.has(n)) parts.push({ attachment: n });
    seen.add(n);
  }
  addText(text.slice(at));
  return parts;
}

/** Images the agent's screen shows: "[Image #1]", "[Image 1]", "📎 1 media attached". */
export function screenImageCount(screen) {
  const text = String(screen || "");
  const media = [...text.matchAll(/📎 (\d+) media attached/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  return media + (text.match(/\[Image #?\d+\]/g) || []).length;
}

/**
 * Transfers every attachment before typing into the prompt. Files become quoted
 * paths the agent can read. Images must show up as native media before submit.
 * @param {object} o
 * @param {string} o.text
 * @param {string} [o.contextSuffix] quoted feed text, appended literally after attachment expansion
 * @param {Map<number, {kind: string}>} o.attachments
 * @param {(n: number) => Promise<string>} o.put path of the file on the agent's machine
 * @param {(text: string) => Promise<any>} o.paste pastes without Enter
 * @param {() => Promise<string|null>} o.read visible screen
 * @param {(keys: string[]) => Promise<any>} o.keys
 * @param {(ms: number) => Promise<any>} o.wait
 * @param {() => boolean} o.idle whether Esc cannot interrupt a turn
 * @param {(prompt: string) => void} [o.onSubmit] reports the assembled prompt just before Enter
 */
export async function deliverMessage({ text, attachments, put, paste, read, keys, wait, idle, onSubmit, contextSuffix = "" }) {
  const parts = splitMessage(text, attachments);
  const paths = new Map();
  for (const part of parts) {
    if (part.attachment) paths.set(part.attachment, await put(part.attachment));
  }
  let typed = 0;
  let submitted = "";
  let pendingText = "";
  const pasteText = async () => {
    // Control characters would end the paste or act as keys.
    const clean = pendingText.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    pendingText = "";
    typed += [...clean].length;
    submitted += clean;
    if (clean) await paste(clean);
  };
  try {
    for (const [index, part] of parts.entries()) {
      if (part.text) {
        pendingText += part.text;
        continue;
      }
      const path = paths.get(part.attachment);
      if (attachments.get(part.attachment).kind === "File") {
        // Adjacent tokens can have no whitespace between them in the draft.
        if (/\S$/.test(pendingText)) pendingText += " ";
        pendingText += JSON.stringify(path).replaceAll("\x7f", "\\u007f");
        if (/^\S/.test(parts[index + 1]?.text || "")) pendingText += " ";
        continue;
      }
      await pasteText();
      const before = screenImageCount(await read());
      // A failed attach leaves the path as text, so count all of it.
      typed += [...path].length;
      await paste(path);
      let attached = false;
      for (let i = 0; i < 25 && !attached; i++) {
        attached = screenImageCount(await read()) > before;
        if (!attached) await wait(200);
      }
      if (!attached) throw new Error("The agent did not attach the image, so nothing was sent");
      submitted += " [Image #1] ";
    }
    pendingText += contextSuffix;
    await pasteText();
  } catch (err) {
    if (typed) await keys(Array(typed).fill("backspace"));
    // Antigravity holds media outside the text; only Esc drops it.
    if (typed && /📎 \d+ media attached/.test((await read()) || "")) {
      if (idle()) await keys(["esc"]);
      else throw new Error(`${err.message}. Remove the attached media in the terminal before retrying`);
    }
    throw err;
  }
  onSubmit?.(submitted);
  await keys(["enter"]);
}
