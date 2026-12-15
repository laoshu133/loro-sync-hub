import { afterEach, expect, it, vi } from "vitest";
import { TFile, type App, type PluginManifest } from "obsidian";
import { VaultDocuments } from "@sync-hub/core/plugin";
import { hashContent, type StoredSyncEvent, type SyncEvent } from "@sync-hub/protocol";
import { DocumentCheckpoints } from "./document-checkpoints";
import SyncHubPlugin from "./main";

function fixture() {
  const plugin = new SyncHubPlugin({} as App, {} as PluginManifest);
  const prepare = plugin as unknown as {
    app: object;
    reconciled: boolean;
    syncCompleted: boolean;
    http: ReturnType<typeof vi.fn>;
    publishObsidianConfig: ReturnType<typeof vi.fn>;
    reconcileLocalVault(): Promise<void>;
    scheduleFile(file: TFile): void;
    scheduleEditor(path: string, content: string): void;
    captureText(path: string, content: string): Promise<boolean>;
    applyRemote(event: StoredSyncEvent): Promise<void>;
    documents: VaultDocuments;
    checkpoints: DocumentCheckpoints;
    loadState(state: Record<string, string>): Promise<void>;
    outbox: { pending(): SyncEvent[] };
    uploadBlob: ReturnType<typeof vi.fn>;
    enqueue: ReturnType<typeof vi.fn>;
    realtime: { isConnected: boolean };
    saveData: ReturnType<typeof vi.fn>;
  };
  return { plugin, prepare };
}

function file(path: string, mtime: number, size: number) {
  return Object.assign(Object.create(TFile.prototype) as TFile, { path, stat: { ctime: 0, mtime, size } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("filters unchanged text and binary files before reading them in reconciliation", async () => {
  const { prepare } = fixture();
  const note = file("note.md", 100, 3);
  const attachment = file("image.png", 110, 3);
  const read = vi.fn(async () => "abc");
  const readBinary = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
  prepare.app = { vault: { configDir: ".obsidian", getFiles: () => [note, attachment], read, readBinary } };
  prepare.reconciled = true;
  prepare.uploadBlob = vi.fn(async () => {});
  prepare.enqueue = vi.fn(async () => {});

  await prepare.reconcileLocalVault();
  await prepare.reconcileLocalVault();
  expect(read).toHaveBeenCalledExactlyOnceWith(note);
  expect(readBinary).toHaveBeenCalledExactlyOnceWith(attachment);
  expect(prepare.uploadBlob).toHaveBeenCalledOnce();

  note.stat.mtime++;
  attachment.stat.size++;
  await prepare.reconcileLocalVault();
  expect(read).toHaveBeenCalledTimes(2);
  expect(readBinary).toHaveBeenCalledTimes(2);
  expect(prepare.uploadBlob).toHaveBeenCalledOnce();
});

it("keeps the pending editor change when Obsidian emits a save during the debounce", async () => {
  vi.useFakeTimers();
  const { prepare } = fixture();
  const note = file("note.md", 100, 3);
  prepare.app = { vault: { configDir: ".obsidian", getAbstractFileByPath: () => note, read: async () => "new" } };
  prepare.reconciled = true;
  prepare.captureText = vi.fn(async () => true);

  prepare.scheduleEditor("note.md", "old");
  await vi.advanceTimersByTimeAsync(500);
  prepare.scheduleEditor("note.md", "new");
  prepare.scheduleFile(note);
  await vi.advanceTimersByTimeAsync(999);
  expect(prepare.captureText).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepare.captureText).toHaveBeenCalledWith("note.md", "new");
  expect(prepare.captureText).not.toHaveBeenCalledWith("note.md", "old");
});

it("merges edits still waiting for the editor debounce before applying a remote update", async () => {
  vi.useFakeTimers();
  const { prepare } = fixture();
  const note = file("note.md", 100, 4);
  const modify = vi.fn(async (_file: TFile, _text: string) => {});
  prepare.app = { vault: { configDir: ".obsidian", getAbstractFileByPath: () => note, modify },
    workspace: { getLeavesOfType: () => [] } };
  prepare.reconciled = true;
  prepare.documents.observe(note.path, "base");
  const replica = new VaultDocuments();
  replica.restoreSnapshot(note.path, prepare.documents.snapshot(note.path)!);
  replica.observe(note.path, "remote base");
  const remote = replica.exportEvent({ eventId: "remote", deviceId: "remote", sequence: 1, path: note.path, operation: "upsert" })!;

  prepare.scheduleEditor(note.path, "base local");
  await prepare.applyRemote({ ...remote, cursor: 1, createdAt: "" });
  expect(modify).toHaveBeenCalledExactlyOnceWith(note, "remote base local");
});

it("sends realtime status and keeps idle polls write-free while WS is connected", async () => {
  vi.useFakeTimers();
  const { plugin, prepare } = fixture();
  plugin.settings = { ...plugin.settings, serverUrl: "https://example.test", vaultName: "vault", apiKey: "key", cursor: 2, cursorEventId: "stored" };
  prepare.reconciled = true;
  prepare.syncCompleted = true;
  prepare.realtime = { isConnected: true };
  prepare.saveData = vi.fn(async () => {});
  prepare.publishObsidianConfig = vi.fn(async () => {});
  const exchange = { status: 200, json: { accepted: [], duplicate: [], events: [], cursor: 2, cursorEventId: "stored", pollAfterMs: 5000 } };
  prepare.http = vi.fn(async () => exchange);

  await plugin.sync();
  expect(JSON.parse(prepare.http.mock.calls[0]![2])).toMatchObject({ realtimeConnected: true, events: [] });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(prepare.http).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepare.http).toHaveBeenCalledTimes(2);
  expect(prepare.saveData).not.toHaveBeenCalled();

  exchange.json.cursor++;
  exchange.json.cursorEventId = "new";
  await plugin.sync();
  expect(prepare.saveData).toHaveBeenCalledOnce();
});

it("shows manual sync progress, flushes the editor debounce and reports completion", async () => {
  vi.useFakeTimers();
  const { plugin, prepare } = fixture();
  plugin.settings = { ...plugin.settings, serverUrl: "https://example.test", vaultName: "vault", apiKey: "key" };
  prepare.app = { vault: { configDir: ".obsidian", getAbstractFileByPath: () => null } };
  prepare.reconciled = true;
  prepare.syncCompleted = true;
  prepare.captureText = vi.fn(async () => true);
  prepare.publishObsidianConfig = vi.fn(async () => {});
  const listener = vi.fn();
  const unsubscribe = plugin.subscribeSyncStatus(listener);
  prepare.http = vi.fn(async () => {
    expect(prepare.captureText).toHaveBeenCalledExactlyOnceWith("note.md", "pending edit");
    return { status: 200, json: { accepted: ["one"], duplicate: [], events: [], cursor: 0, pollAfterMs: 5000 } };
  });

  prepare.scheduleEditor("note.md", "pending edit");
  const pending = plugin.sync(true);
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ running: true, text: "Preparing local changes…" }));
  await pending;
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ running: true, text: "Syncing… 1 sent, 0 received." }));
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ running: false, lastSuccess: expect.any(Date) }));
  unsubscribe();
});

it("shows why manual sync cannot start when offline", async () => {
  vi.stubGlobal("navigator", { onLine: false });
  const { plugin, prepare } = fixture();
  const listener = vi.fn();
  const unsubscribe = plugin.subscribeSyncStatus(listener);
  prepare.http = vi.fn();
  await plugin.sync(true);
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ running: false, text: expect.stringContaining("Offline") }));
  expect(prepare.http).not.toHaveBeenCalled();
  unsubscribe();
});

it("only loads snapshots needed for outbox recovery or document access and merges after eviction", async () => {
  vi.useFakeTimers();
  const { prepare } = fixture();
  const recoveredPath = "pending.md";
  const notePath = "target.md";
  const original = new VaultDocuments();
  original.observe(notePath, "base");
  original.observe(recoveredPath, "queued");
  const pending = original.exportEvent({
    eventId: "pending", deviceId: "device", sequence: 1, path: recoveredPath, operation: "upsert", initialize: true,
  })!;
  const base = original.snapshot(notePath)!;
  const encode = new TextEncoder();
  const files = new Map<string, string>();
  for (const path of [notePath, recoveredPath]) {
    const key = await hashContent(encode.encode(path));
    files.set(`.obsidian/plugins/test/documents/test-binding/${key}.loro`, JSON.stringify({ path, snapshot: original.snapshot(path) }));
  }
  original.clear();
  const list = vi.fn();
  const read = vi.fn(async (path: string) => files.get(path)!);
  const process = async (path: string, fn: (value: string) => string) => {
    const value = fn(files.get(path)!);
    files.set(path, value);
    return value;
  };
  const note = file(notePath, 100, 4);
  const modify = vi.fn(async (_file: TFile, _text: string) => {});
  prepare.app = {
    vault: { configDir: ".obsidian", adapter: { exists: async (path: string) => files.has(path), list, read, process },
      getAbstractFileByPath: () => note, modify },
    workspace: { getLeavesOfType: () => [] },
  };
  Object.assign(prepare, { manifest: { id: "test" }, documentStoreId: "test-binding", saveData: vi.fn(async () => {}) });

  await prepare.loadState({ outbox: "[]" });
  expect(list).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(prepare.documents.has(notePath)).toBe(false);

  await prepare.loadState({ outbox: JSON.stringify([pending]) });
  expect(read).toHaveBeenCalledOnce();
  expect(prepare.documents.text(recoveredPath)).toBe("queued");
  expect(prepare.documents.has(notePath)).toBe(false);

  await expect(prepare.captureText(notePath, "base local")).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(prepare.outbox.pending().find((event) => event.path === notePath)?.initialize).toBe(false);
  await prepare.checkpoints.flush();
  for (let i = 0; i < 128; i++) {
    const path = `filler-${i}.md`;
    prepare.documents.restoreSnapshot(path, base);
  }
  // A capture of the final cached document triggers trimming without modifying it.
  await expect(prepare.captureText("filler-127.md", "base")).resolves.toBe(true);
  expect(prepare.documents.has(notePath)).toBe(false);
  expect(prepare.documents.has(recoveredPath)).toBe(true);

  const replica = new VaultDocuments();
  replica.restoreSnapshot(notePath, base);
  replica.observe(notePath, "remote base");
  const remote = replica.exportEvent({ eventId: "remote", deviceId: "remote", sequence: 1, path: notePath, operation: "upsert" })!;
  await prepare.applyRemote({ ...remote, cursor: 1, createdAt: "" });
  expect(read).toHaveBeenCalledTimes(3);
  expect(modify).toHaveBeenCalledExactlyOnceWith(note, "remote base local");
  await prepare.checkpoints.flush();
  replica.clear();
  prepare.documents.clear();
});
