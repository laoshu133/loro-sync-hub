import type { LoroDoc } from "loro-crdt";
import { normalizeVaultPath } from "@sync-hub/protocol";

const TEXT_CONTAINER = "content";

export function readDocumentText(doc: LoroDoc): string {
  return doc.getText(TEXT_CONTAINER).toString();
}

export function initializeDocument(doc: LoroDoc, content: string): void {
  const text = doc.getText(TEXT_CONTAINER);
  if (text.length === 0 && content) text.insert(0, content);
}

/** Reconciles a full disk snapshot with the last observed local state. */
export function reconcileDocument(doc: LoroDoc, previous: string, next: string): void {
  if (previous === next) return;
  const text = doc.getText(TEXT_CONTAINER);
  if (text.toString() !== previous) {
    throw new Error("Document base does not match the observed file state");
  }
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let previousEnd = previous.length;
  let nextEnd = next.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1] === next[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }
  if (previousEnd > start) text.delete(start, previousEnd - start);
  if (nextEnd > start) text.insert(start, next.slice(start, nextEnd));
}

export function validateDocumentPath(path: string): string {
  const normalized = normalizeVaultPath(path);
  if (/(^|\/)\.obsidian\/plugins\/(obsidian-sync-hub|loro-sync-hub)\//.test(normalized)) {
    throw new Error("Plugin private state cannot be synchronized");
  }
  return normalized;
}
