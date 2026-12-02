import { attachmentMarker, attachmentsIn } from "./composer-attachments.js";

/** Snapshots only the attachments referenced by this message, including unfinished clipboard saves. */
export function snapshotQueuedAttachments(text, attachments) {
  return attachmentsIn(text, attachments).map((number) => {
    const { kind, name, path } = attachments.get(number);
    return { number, kind, name: name ?? null, path };
  });
}

/** Reassigns queued markers when importing their files into another composer's draft. */
export function restoreQueuedText(message, registerAttachment) {
  const markers = new Map(message.attachments.map(({ number, kind, name, path }) => [
    attachmentMarker(number, kind),
    path ? attachmentMarker(registerAttachment({ kind, name, path }), kind) : "",
  ]));
  return message.text.replace(/\[(?:Image|File) #\d+\]/g, (marker) => markers.get(marker) ?? marker);
}
