import { configObject, normalizeVaultPath, type ExchangeResponse, type StoredSyncEvent } from "@sync-hub/protocol";

// Browsers use a signed 32-bit timer delay.
const MAX_POLL_DELAY = 2 ** 31 - 1;

function isCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isVaultPath(value: unknown): value is string {
  if (!isId(value)) return false;
  try {
    return normalizeVaultPath(value) === value;
  } catch {
    return false;
  }
}

function isStoredEvent(value: unknown): value is StoredSyncEvent {
  const event = configObject(value);
  if (!event || !isId(event.eventId) || !isId(event.deviceId) || !isCursor(event.cursor) ||
      !isCursor(event.sequence) || event.sequence === 0 || typeof event.createdAt !== "string" ||
      !isVaultPath(event.path) || (event.oldPath !== undefined && !isVaultPath(event.oldPath)) ||
      (event.kind !== undefined && event.kind !== "text" && event.kind !== "binary") ||
      (event.payload !== undefined && typeof event.payload !== "string") ||
      (event.size !== undefined && !isCursor(event.size)) ||
      (event.mtime !== undefined && (typeof event.mtime !== "number" || !Number.isFinite(event.mtime))) ||
      (event.initialize !== undefined && typeof event.initialize !== "boolean")) return false;
  switch (event.operation) {
    case "upsert": return event.kind !== undefined && isId(event.payload);
    case "rename": return event.oldPath !== undefined;
    case "delete": return true;
    default: return false;
  }
}

export function parseSyncPage(value: unknown, previousCursor: number): Pick<ExchangeResponse, "cursor" | "cursorEventId" | "events" | "hasMore"> {
  const page = configObject(value);
  if (!page || !isCursor(page.cursor) || typeof page.hasMore !== "boolean" ||
      (page.cursorEventId !== undefined && !isId(page.cursorEventId)) || !Array.isArray(page.events)) {
    throw new Error("The server returned an invalid sync page.");
  }

  const events: StoredSyncEvent[] = [];
  let cursor = previousCursor;
  for (const event of page.events as unknown[]) {
    if (!isStoredEvent(event) || event.cursor <= cursor) throw new Error("The server returned an invalid sync event.");
    events.push(event);
    cursor = event.cursor;
  }
  const last = events.at(-1);
  if (page.cursor !== cursor || (page.hasMore && !last) ||
      (cursor === 0 && page.cursorEventId !== undefined) ||
      (last && page.cursorEventId !== undefined && page.cursorEventId !== last.eventId)) {
    throw new Error("The server returned an invalid sync cursor.");
  }
  return { cursor, cursorEventId: page.cursorEventId, events, hasMore: page.hasMore };
}

export function parseExchangeResponse(value: unknown, previousCursor: number, sentIds: ReadonlySet<string>): ExchangeResponse {
  const page = parseSyncPage(value, previousCursor);
  const response = configObject(value)!;
  const validAcknowledgments = (ids: unknown): ids is string[] =>
    Array.isArray(ids) && ids.every((id: unknown) => isId(id) && sentIds.has(id));
  if (!validAcknowledgments(response.accepted) || !validAcknowledgments(response.duplicate) ||
      !isCursor(response.pollAfterMs) || response.pollAfterMs === 0 || response.pollAfterMs > MAX_POLL_DELAY) {
    throw new Error("The server returned an invalid sync acknowledgment or polling interval.");
  }
  return { ...page, accepted: response.accepted, duplicate: response.duplicate, pollAfterMs: response.pollAfterMs };
}
