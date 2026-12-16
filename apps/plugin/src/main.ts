import { ensureLoroReady, Outbox, VaultDocuments, type OutboxStorage } from "@sync-hub/core/plugin";
import { configObject, hashContent, IgnoreRules, isTextPath, normalizeName, normalizeVaultPath, type StoredSyncEvent, type SyncEvent } from "@sync-hub/protocol";
import { type ButtonComponent, MarkdownView, Modal, Notice, Platform, Plugin, PluginSettingTab, requestUrl, Setting, TFile, type App, type TAbstractFile } from "obsidian";
import { RealtimeConnection } from "./realtime";
import { checkManualVault, hasRemoteCheckpoint, listRemoteVaults, normalizeServerUrl, type RemoteVault } from "./connection";
import { conflictCopyPath, mergeStrategies, RemoteVaultContents, type MergeStrategy } from "./initial-merge";
import { readConfigChanges } from "./obsidian-config";
import { SYNC_LOG_VIEW, SyncLog, SyncLogView } from "./sync-log";
import { DocumentCheckpoints, SnapshotFiles } from "./document-checkpoints";
import { isOffline, pollDelay } from "./sync-timing";
import { parseExchangeResponse, parseSyncPage } from "./sync-response";

interface Settings {
  serverUrl: string;
  vaultName: string;
  vaultId?: string;
  cursorEventId?: string;
  expectEmpty?: boolean;
  initialMerge?: MergeStrategy;
  apiKey: string;
  deviceId: string;
  cursor: number;
  sequence: number;
  exclusionRules: string;
}

const DEFAULT_SETTINGS: Settings = { serverUrl: "", vaultName: "", apiKey: "", deviceId: "", cursor: 0, sequence: 0, exclusionRules: "" };

interface SavedBinding {
  settings: Settings;
  state: Record<string, string>;
  documentStoreId?: string;
}

type Connection = { serverUrl: string; apiKey: string; vaultName: string; vaultId?: string };

class PluginDataStore implements OutboxStorage {
  constructor(private readonly persist: (state: Record<string, string>) => Promise<void>, private readonly state: Record<string, string>) {}
  async get(key: string) { return this.state[key] ?? null; }
  async set(key: string, value: string) { this.state[key] = value; await this.persist(this.state); }
  async load() { return JSON.parse(this.state.outbox ?? "[]") as SyncEvent[]; }
  async save(events: SyncEvent[]) { this.state.outbox = JSON.stringify(events); await this.persist(this.state); }
  snapshot() { return { ...this.state }; }
}

const RECONCILE_INTERVAL = 5 * 60_000;
const CONFIG_SCAN_INTERVAL = 60_000;
const DOCUMENT_CACHE_CAPACITY = 128;
type FileStats = Pick<TFile["stat"], "mtime" | "size">;
type SyncStatus = { text: string; running: boolean; lastSuccess?: Date };

function sameStats(a: FileStats | undefined, b: FileStats) {
  return a?.mtime === b.mtime && a.size === b.size;
}

export default class SyncHubPlugin extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  private readonly log = new SyncLog();
  private documents = new VaultDocuments(DOCUMENT_CACHE_CAPACITY);
  private readonly pinnedDocuments = new Map<string, number>();
  private outbox?: Outbox;
  private store?: PluginDataStore;
  private checkpoints?: DocumentCheckpoints;
  private documentStoreId = "";
  private dataWrite = Promise.resolve();
  private syncing = false;
  private manualSyncRequested = false;
  private syncStatus: SyncStatus = { text: "Ready to sync.", running: false };
  private readonly syncStatusListeners = new Set<(status: SyncStatus) => void>();
  private wakeAgain = false;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private pendingImmediateSync = false;
  private fallbackPollAfter = 5000;
  private readonly pendingWrites = new Map<string, string>();
  private readonly observed = new Map<string, string>();
  private readonly observedStats = new Map<string, FileStats>();
  private readonly remoteTrash = new WeakSet<TAbstractFile>();
  private readonly debouncers = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>();
  private readonly fileChains = new Map<string, Promise<void>>();
  private scanTimer?: ReturnType<typeof setInterval>;
  private scanOnFocus?: ReturnType<typeof setTimeout>;
  private unloaded = false;
  private scanning = false;
  private statusBar?: HTMLElement;
  private realtime?: RealtimeConnection;
  private reconciled = false;
  private remoteApplying = false;
  private syncCompleted = false;
  private syncFailed = false;
  private switchingConnection = false;
  private historyBlocked = false;
  private previousBindings: SavedBinding[] = [];
  private readonly awaitingInitialization = new Set<string>();
  private syncingPromise?: Promise<void>;
  private ignored = new IgnoreRules([]);
  private nextConfigScan = 0;
  private configSyncFailed = false;

  async onload() {
    await ensureLoroReady();
    const saved = await this.loadData() as (Partial<SavedBinding> & { previousBindings?: SavedBinding[] }) | null;
    this.settings = { ...DEFAULT_SETTINGS, ...saved?.settings };
    this.previousBindings = saved?.previousBindings ?? [];
    this.ignored = new IgnoreRules(this.settings.exclusionRules.split("\n"));
    if (!this.settings.deviceId) this.settings.deviceId = crypto.randomUUID();
    this.documentStoreId = saved?.documentStoreId ?? this.settings.deviceId;
    const state = saved?.state ?? {};
    let migrated = await this.snapshotFiles(this.documentStoreId).migrate(state);
    for (const [index, binding] of this.previousBindings.entries()) {
      const id = binding.documentStoreId ?? `legacy-${index}`;
      if (!await this.snapshotFiles(id).migrate(binding.state)) continue;
      binding.documentStoreId = id;
      migrated = true;
    }
    if (migrated) await this.persistState(state);
    await this.loadState(state);
    this.addSettingTab(new SyncHubSettingTab(this.app, this));
    this.statusBar = this.addStatusBarItem();
    this.statusBar.setText("Sync Hub: idle");
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync(true) });
    this.addCommand({ id: "apply-connection-file", name: "Apply connection from file", callback: () => {
      void this.applyConnectionFile().catch((error) => this.report("Could not apply connection file", error));
    } });
    this.registerView(SYNC_LOG_VIEW, (leaf) => new SyncLogView(leaf, this.log));
    this.addCommand({ id: "open-sync-log", name: "Open sync log", callback: () => {
      void this.openSyncLog().catch((error) => this.report("Could not open sync log", error));
    } });
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("modify", (file) => { if (file instanceof TFile) this.scheduleFile(file); }));
      this.registerEvent(this.app.vault.on("create", (file) => { if (file instanceof TFile) this.scheduleFile(file); }));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && this.reconciled && !this.switchingConnection && !this.remoteApplying) {
          const path = normalizeVaultPath(file.path);
          const source = normalizeVaultPath(oldPath);
          const beforeRename = this.fileChains.get(source);
          void this.serialize(path, async () => {
            await beforeRename;
            await this.rename(file, source, path);
          });
        }
      }));
      this.registerEvent(this.app.vault.on("delete", (file) => {
        if (this.remoteTrash.delete(file)) return;
        if (file instanceof TFile && this.reconciled && !this.switchingConnection && !this.remoteApplying) {
          const path = normalizeVaultPath(file.path);
          void this.serialize(path, () => this.remove(path));
        }
      }));
      this.registerEvent(this.app.workspace.on("editor-change", (editor, info) => {
        if (info.file) this.scheduleEditor(info.file.path, editor.getValue());
      }));
      if (typeof window !== "undefined") {
        this.registerDomEvent(window, "focus", () => this.scheduleReconcile());
        this.registerDomEvent(window, "offline", () => {
          clearTimeout(this.syncTimer);
          this.syncTimer = undefined;
          this.pendingImmediateSync = false;
          this.realtime?.pause();
          this.updateSyncStatus("Offline. Sync resumes when you reconnect.");
        });
        this.registerDomEvent(window, "online", () => {
          this.realtime?.connect();
          this.scheduleSync(0);
          this.scheduleReconcile();
        });
      }
      if (typeof document !== "undefined") this.registerDomEvent(document, "visibilitychange", () => {
        if (document.hidden) {
          if (this.syncTimer) this.scheduleSync(this.fallbackPollAfter);
        } else {
          this.scheduleSync(0);
          this.scheduleReconcile();
        }
      });
      if (Platform.isDesktopApp) this.scanTimer = setInterval(() => {
        if (typeof document === "undefined" || !document.hidden) this.scheduleReconcile();
      }, RECONCILE_INTERVAL);
      this.connectRealtime();
      this.scheduleSync(0);
    });
  }

  private snapshotFiles(id: string) {
    return new SnapshotFiles(this.app.vault.adapter, `${this.app.vault.configDir}/plugins/${this.manifest.id}/documents`, id);
  }

  private async loadState(state: Record<string, string>) {
    this.documents.clear();
    const documents = new VaultDocuments(DOCUMENT_CACHE_CAPACITY);
    const files = this.snapshotFiles(this.documentStoreId);
    this.documents = documents;
    this.checkpoints = new DocumentCheckpoints(files, (path) => documents.snapshot(path),
      (error) => this.report("Could not save document snapshots", error),
      () => this.evictDocuments());
    this.nextConfigScan = 0;
    this.awaitingInitialization.clear();
    this.store = new PluginDataStore((value) => this.persistState(value), state);
    this.outbox = new Outbox(this.store);
    await this.outbox.restore();
    for (const event of this.outbox.pending(Number.MAX_SAFE_INTEGER)) {
      if (event.operation === "rename" && event.oldPath) {
        const oldPath = event.oldPath;
        await this.withDocuments([oldPath, event.path], () => {
          if (!documents.has(oldPath) || documents.has(event.path)) return;
          documents.move(oldPath, event.path);
          this.checkpoints?.move(oldPath, event.path);
        });
      } else if (event.kind === "text" && event.payload) {
        const payload = event.payload;
        if (event.initialize) this.awaitingInitialization.add(event.path);
        await this.withDocuments([event.path], () => {
          if (event.initialize && documents.has(event.path)) return;
          // The outbox can survive a shutdown before the debounced checkpoint.
          documents.import(event.path, payload);
          this.checkpoints?.mark(event.path);
        });
      }
    }
  }

  private async ensureDocument(path: string) {
    if (this.documents.has(path)) return;
    const snapshot = await this.checkpoints?.read(path);
    if (snapshot && !this.documents.has(path)) this.documents.restoreSnapshot(path, snapshot);
  }

  private async withDocuments<T>(paths: readonly string[], work: () => T | Promise<T>): Promise<T> {
    for (const path of paths) this.pinnedDocuments.set(path, (this.pinnedDocuments.get(path) ?? 0) + 1);
    try {
      for (const path of paths) await this.ensureDocument(path);
      return await work();
    } finally {
      for (const path of paths) {
        const count = this.pinnedDocuments.get(path)!;
        if (count === 1) this.pinnedDocuments.delete(path);
        else this.pinnedDocuments.set(path, count - 1);
      }
      this.evictDocuments();
    }
  }

  private evictDocuments() {
    this.documents.evict((path) => this.pinnedDocuments.has(path) || this.awaitingInitialization.has(path) ||
      this.checkpoints?.isDirty(path) === true);
  }

  private vaultSelector(): string {
    return this.settings.vaultId || this.settings.vaultName;
  }

  private connectRealtime() {
    this.realtime?.stop();
    this.realtime = undefined;
    if (!this.settings.serverUrl || !this.vaultSelector() || !this.settings.apiKey) return;
    const endpoint = this.settings.serverUrl.replace(/\/$/, "");
    const selector = this.vaultSelector();
    try {
      const url = new URL(`${endpoint}/api/v1/realtime`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("vaultName", selector);
      this.realtime = new RealtimeConnection(url.toString(), () => this.scheduleSync(0), async () => {
        const response = await this.http(`${endpoint}/api/v1/realtime-ticket?vault=${encodeURIComponent(selector)}`, "GET");
        if (response.status !== 200) throw new Error(`Realtime authentication failed (HTTP ${response.status})`);
        const ticket = configObject(response.json)?.ticket;
        if (typeof ticket !== "string" || !ticket) throw new Error("The server returned an invalid realtime ticket.");
        return ticket;
      }, (level, message) => this.log.write(level, message), (connected) => {
        if (connected) this.scheduleSync(0);
        else this.scheduleSync(this.fallbackPollAfter);
      });
      this.realtime.connect();
    } catch (error) {
      this.report("Could not configure realtime notifications", error);
    }
  }

  async onunload() {
    this.unloaded = true;
    clearTimeout(this.syncTimer);
    clearTimeout(this.scanOnFocus);
    for (const { timer } of this.debouncers.values()) clearTimeout(timer);
    this.debouncers.clear();
    this.realtime?.stop();
    if (this.scanTimer) clearInterval(this.scanTimer);
    try {
      await this.syncingPromise;
      for (const [path, content] of this.pendingWrites) {
        void this.serialize(path, () => this.captureText(path, content));
      }
      await Promise.allSettled(this.fileChains.values());
      await this.checkpoints?.flush();
      this.documents.clear();
    } catch (error) {
      this.report("Could not flush plugin state", error);
    }
  }

  async openSyncLog() {
    const { workspace } = this.app;
    let [leaf] = workspace.getLeavesOfType(SYNC_LOG_VIEW);
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf("tab");
      await leaf.setViewState({ type: SYNC_LOG_VIEW, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  private scheduleEditor(path: string, content: string) {
    path = normalizeVaultPath(path);
    if (this.unloaded || this.switchingConnection || !this.reconciled || this.remoteApplying || !this.isSyncable(path)) return;
    this.pendingWrites.set(path, content);
    this.scheduleCapture(path, 1000, async () => {
      if (this.pendingWrites.get(path) !== content) return;
      if (!await this.captureText(path, content)) return;
      // Keep the edit available for a remote update until Obsidian saves it.
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) await this.captureFile(file);
    });
  }

  private cancelCapture(path: string) {
    clearTimeout(this.debouncers.get(path)?.timer);
    this.debouncers.delete(path);
  }

  private scheduleCapture(path: string, delay: number, capture: () => Promise<void>) {
    this.cancelCapture(path);
    const run = () => {
      this.cancelCapture(path);
      return this.serialize(path, capture);
    };
    this.debouncers.set(path, { timer: setTimeout(() => void run(), delay), run });
  }

  private async flushCaptures() {
    for (const { run } of this.debouncers.values()) void run();
    await Promise.all(this.fileChains.values());
  }

  private serialize(path: string, work: () => Promise<unknown>): Promise<void> {
    const previous = this.fileChains.get(path) ?? Promise.resolve();
    const next = previous.then(work).then(() => undefined, (error) => this.report(`Could not capture ${path}`, error));
    this.fileChains.set(path, next);
    void next.finally(() => { if (this.fileChains.get(path) === next) this.fileChains.delete(path); });
    return next;
  }

  private async http(url: string, method: string, body?: string | ArrayBuffer): Promise<{ status: number; json: unknown; bytes: ArrayBuffer }> {
    const response = await requestUrl({ url, method, body, headers: { Authorization: `Bearer ${this.settings.apiKey}`, "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream" }, throw: false });
    const isJson = response.headers["content-type"]?.includes("application/json") ?? false;
    return { status: response.status, json: isJson ? response.json : undefined, bytes: response.arrayBuffer };
  }

  private scheduleFile(file: TFile) {
    if (this.unloaded || this.switchingConnection || !this.reconciled || this.remoteApplying || !this.isSyncable(file.path)) return;
    const path = normalizeVaultPath(file.path);
    this.observedStats.delete(path);
    const existing = this.debouncers.get(path);
    if (existing && this.pendingWrites.has(path)) return;
    this.scheduleCapture(path, 100, () => this.captureFile(file));
  }

  private async captureText(path: string, content: string) {
    try {
      const normalized = normalizeVaultPath(path);
      await this.withDocuments([normalized], async () => {
        const initialize = !this.documents.has(normalized);
        this.documents.observe(normalized, content);
        if (!this.awaitingInitialization.has(normalized)) await this.enqueueDocument(normalized, initialize);
      });
      this.observed.set(normalized, content);
      return true;
    } catch (error) {
      this.report(`Could not capture edit to ${path}`, error);
      return false;
    }
  }

  private async captureFile(file: TFile) {
    try {
      const path = normalizeVaultPath(file.path);
      if (!this.isSyncable(path)) return;
      const { mtime, size } = file.stat;
      if (isTextPath(path)) {
        const content = await this.app.vault.read(file);
        if (this.pendingWrites.has(path) && this.pendingWrites.get(path) !== content) return;
        if (this.observed.get(path) !== content && !await this.captureText(path, content)) return;
        if (this.pendingWrites.get(path) === content) this.pendingWrites.delete(path);
      } else {
        const bytes = new Uint8Array(await this.app.vault.readBinary(file));
        const hash = await hashContent(bytes);
        if (this.observed.get(path) !== hash) {
          await this.uploadBlob(hash, bytes);
          await this.enqueue({ operation: "upsert", path, kind: "binary", payload: hash, size: bytes.length, mtime });
          this.observed.set(path, hash);
        }
      }
      if (normalizeVaultPath(file.path) === path && sameStats({ mtime, size }, file.stat)) {
        this.observedStats.set(path, { mtime, size });
      }
    } catch (error) { this.report(`Could not capture local file ${file.path}`, error); }
  }

  private async rename(file: TFile, oldPath: string, path: string) {
    if (path === oldPath) return;
    this.observed.delete(oldPath);
    this.observedStats.delete(oldPath);
    this.observedStats.delete(path);
    this.cancelCapture(oldPath);
    const content = this.pendingWrites.get(oldPath);
    this.pendingWrites.delete(oldPath);
    if (!this.isSyncable(path) || this.isLocalOnlyPath(oldPath)) return;
    await this.withDocuments([oldPath, path], async () => {
      await this.outbox?.enqueue({ eventId: crypto.randomUUID(), deviceId: this.settings.deviceId,
        sequence: ++this.settings.sequence, operation: "rename", path, oldPath });
      this.documents.move(oldPath, path);
      this.checkpoints?.move(oldPath, path);
      if (content !== undefined) {
        this.pendingWrites.set(path, content);
        await this.captureText(path, content);
      }
    });
    this.scheduleSync(0);
    if (normalizeVaultPath(file.path) === path) await this.captureFile(file);
  }

  private async remove(path: string) {
    path = normalizeVaultPath(path);
    this.observed.delete(path);
    this.observedStats.delete(path);
    this.pendingWrites.delete(path);
    this.cancelCapture(path);
    if (!this.isSyncable(path)) return;
    await this.enqueue({ operation: "delete", path });
  }

  private async enqueueDocument(path: string, initialize: boolean) {
    if (!this.store) return;
    const event = this.documents.exportEvent({ eventId: crypto.randomUUID(), deviceId: this.settings.deviceId, sequence: this.settings.sequence + 1, operation: "upsert", path, initialize });
    if (event) {
      this.settings.sequence = event.sequence;
      if (initialize) this.awaitingInitialization.add(path);
      const persisted = this.outbox?.enqueue(event);
      this.checkpoints?.mark(path);
      await persisted;
      this.scheduleSync(0);
    }
  }

  private async enqueue(event: Omit<SyncEvent, "eventId" | "deviceId" | "sequence">) {
    await this.outbox?.enqueue({ ...event, eventId: crypto.randomUUID(), deviceId: this.settings.deviceId, sequence: ++this.settings.sequence });
    this.scheduleSync(0);
  }

  private scheduleSync(delay: number) {
    if (this.unloaded || isOffline() || (delay > 0 && this.pendingImmediateSync)) return;
    clearTimeout(this.syncTimer);
    this.pendingImmediateSync = delay === 0;
    const hidden = typeof document !== "undefined" && document.hidden;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      this.pendingImmediateSync = false;
      void this.sync();
    }, delay === 0 ? 0 : pollDelay(delay, !!this.realtime?.isConnected, hidden));
  }

  subscribeSyncStatus(listener: (status: SyncStatus) => void) {
    this.syncStatusListeners.add(listener);
    listener(this.syncStatus);
    return () => { this.syncStatusListeners.delete(listener); };
  }

  private updateSyncStatus(text: string, running = false, lastSuccess = this.syncStatus.lastSuccess) {
    this.syncStatus = { text, running, lastSuccess };
    for (const listener of this.syncStatusListeners) listener(this.syncStatus);
  }

  async sync(manual = false) {
    if (this.unloaded) return;
    if (isOffline()) {
      this.updateSyncStatus("Offline. Sync resumes when you reconnect.");
      return;
    }
    if (this.switchingConnection || this.historyBlocked) {
      this.updateSyncStatus(this.historyBlocked ? "Sync paused. Check the vault connection and server backup." : "Applying the vault connection…");
      return;
    }
    if (this.syncing) {
      if (manual) this.manualSyncRequested = true;
      this.wakeAgain = true;
      return manual ? this.syncingPromise : undefined;
    }
    if (!this.settings.serverUrl || !this.settings.vaultName || !this.settings.apiKey) {
      this.updateSyncStatus("Set the server URL, vault, and API key to sync.");
      return;
    }
    if (this.syncingPromise) return this.syncingPromise;
    this.syncing = true;
    this.manualSyncRequested = manual;
    this.updateSyncStatus("Syncing…", true);
    if (manual) this.log.write("info", "Manual sync started.");
    this.syncingPromise = this.runSync(manual);
    return this.syncingPromise;
  }

  private async runSync(manual: boolean): Promise<void> {
    const firstSync = !this.syncCompleted;
    let accepted = 0;
    let received = 0;
    let pollAfter = 5000;
    try {
      if (this.settings.initialMerge && !this.switchingConnection) await this.mergeInitialFiles(this.settings.initialMerge);
      do {
        this.wakeAgain = false;
        if (this.unloaded || this.switchingConnection) return;
        if (isOffline()) {
          this.updateSyncStatus("Offline. Sync resumes when you reconnect.");
          return;
        }
        if (this.manualSyncRequested) {
          this.manualSyncRequested = false;
          manual = true;
          this.updateSyncStatus("Preparing local changes…", true);
          await this.flushCaptures();
        }
        if (this.unloaded || this.switchingConnection) return;
        if (isOffline()) {
          this.updateSyncStatus("Offline. Sync resumes when you reconnect.");
          return;
        }
        const events = this.reconciled ? this.outbox?.pending() ?? [] : [];
        if (events.length) await this.checkpoints?.flush();
        const cursorBefore = this.settings.cursor;
        const realtimeConnected = !!this.realtime?.isConnected;
        const response = await this.http(`${this.settings.serverUrl.replace(/\/$/, "")}/api/v1/sync/exchange?vault=${encodeURIComponent(this.vaultSelector())}`, "POST", JSON.stringify({ vault: this.vaultSelector(), deviceId: this.settings.deviceId, cursor: this.settings.cursor, cursorEventId: this.settings.cursorEventId, expectEmpty: this.settings.expectEmpty, realtimeConnected, events }));
        if (response.status !== 200) {
          const body = configObject(response.json);
          const error = typeof body?.error === "string" ? body.error : undefined;
          const code = body?.code;
          if (code === "SYNC_HISTORY_CHANGED" || (response.status === 400 && error?.startsWith("Device cursor is ahead"))) {
            this.historyBlocked = true;
            this.report("Sync is paused", error ?? "Check the vault connection and server backup.");
            this.statusBar?.setText("Sync Hub: check connection");
            this.updateSyncStatus("Sync paused. Check the vault connection and server backup.");
            this.realtime?.stop();
            return;
          }
          throw new Error(`HTTP ${response.status}: ${error ?? "Unknown server error"}`);
        }
        const result = parseExchangeResponse(response.json, cursorBefore, new Set(events.map((event) => event.eventId)));
        if (result.cursor === cursorBefore && result.cursorEventId && this.settings.cursorEventId &&
            result.cursorEventId !== this.settings.cursorEventId) {
          throw new Error("The server returned an invalid sync checkpoint.");
        }
        accepted += result.accepted.length;
        received += result.events.filter((event) => event.deviceId !== this.settings.deviceId).length;
        const pendingInitializations = new Map((this.outbox?.pending() ?? []).filter((event) => event.initialize).map((event) => [event.eventId, event]));
        const confirmedInitializations = new Set<string>();
        for (const event of result.events) {
          const initial = pendingInitializations.get(event.eventId);
          if (initial && event.payload) {
            const payload = event.payload;
            await this.withDocuments([event.path], async () => {
              const local = this.pendingWrites.get(event.path) ?? await this.readLocal(event.path) ?? this.documents.text(event.path);
              this.documents.rebase(event.path, payload, local);
              this.awaitingInitialization.delete(event.path);
              this.checkpoints?.mark(event.path);
              if (!await this.captureText(event.path, local)) throw new Error(`Could not checkpoint initialization of ${event.path}`);
            });
            confirmedInitializations.add(event.eventId);
          } else if (event.deviceId !== this.settings.deviceId) {
            await this.applyRemote(event);
          }
        }
        const acknowledged = [...confirmedInitializations, ...[...result.accepted, ...result.duplicate]
          .filter((id) => !pendingInitializations.has(id))];
        const cursor = result.cursor;
        const cursorEventId = result.cursorEventId ?? result.events.at(-1)?.eventId ?? this.settings.cursorEventId;
        const settingsChanged = cursor !== cursorBefore || cursorEventId !== this.settings.cursorEventId ||
          this.settings.expectEmpty !== undefined;
        if (settingsChanged || acknowledged.length) await this.checkpoints?.flush();
        await this.outbox?.acknowledge(acknowledged);
        if (settingsChanged) {
          await this.persistSyncProgress({ cursor, cursorEventId, expectEmpty: undefined });
        }
        if (accepted || received) this.updateSyncStatus(`Syncing… ${accepted} sent, ${received} received.`, true);
        if (!this.reconciled && !result.hasMore && !this.switchingConnection) {
          this.reconciled = true;
          await this.reconcileLocalVault();
        }
        this.statusBar?.setText("Sync Hub: synced");
        if (result.hasMore) this.wakeAgain = true;
        if (events.length && this.settings.cursor === cursorBefore) this.wakeAgain = true;
        if (this.outbox?.pending().length) this.wakeAgain = true;
        if (!this.syncCompleted) { this.syncCompleted = true; this.wakeAgain = true; }
        pollAfter = result.pollAfterMs;
        this.fallbackPollAfter = realtimeConnected ? Math.min(pollAfter, 5000) : pollAfter;
      } while (this.wakeAgain);
      const summary = accepted || received ? `${accepted} changes sent, ${received} received.` : "No changes to sync.";
      if (manual || firstSync || this.syncFailed || accepted || received) {
        this.log.write("info", `Sync completed. ${summary}`);
      }
      this.syncFailed = false;
      if (this.reconciled && !this.switchingConnection && !this.unloaded && !isOffline()) {
        await this.publishObsidianConfig(manual || accepted > 0 || received > 0);
      }
      if (!isOffline() && !this.switchingConnection) this.updateSyncStatus(`Synced. ${summary}`, false, new Date());
      this.scheduleSync(this.wakeAgain || this.outbox?.pending().length ? 0
        : this.realtime?.isConnected ? pollAfter : this.fallbackPollAfter);
    } catch (error) {
      this.syncFailed = true;
      this.report("Sync failed (retrying in 15 seconds)", error);
      this.statusBar?.setText("Sync Hub: retrying");
      const detail = this.errorMessage(error);
      this.updateSyncStatus(`Sync failed. ${this.settings.apiKey ? detail.replaceAll(this.settings.apiKey, "[redacted]") : detail}`);
      this.scheduleSync(15000);
    } finally {
      this.syncing = false;
      this.syncingPromise = undefined;
      if (this.syncStatus.running) this.updateSyncStatus("Sync paused.");
      if (this.manualSyncRequested && !this.unloaded && !this.switchingConnection && !isOffline()) void this.sync(true);
    }
  }

  private async applyRemote(event: StoredSyncEvent) {
    if (!this.isSyncable(event.path) || (event.oldPath && this.isLocalOnlyPath(event.oldPath))) return;
    this.remoteApplying = true;
    try {
    if (event.operation === "rename" && event.oldPath) {
      this.cancelCapture(event.oldPath);
      await this.fileChains.get(event.oldPath);
      const source = this.app.vault.getAbstractFileByPath(event.oldPath);
      const previous = this.observed.get(event.oldPath);
      const unchanged = source instanceof TFile && sameStats(this.observedStats.get(event.oldPath), source.stat);
      if (source) await this.app.vault.rename(source, event.path);
      this.observed.delete(event.oldPath);
      this.observedStats.delete(event.oldPath);
      this.observedStats.delete(event.path);
      if (unchanged && previous !== undefined) this.rememberRemote(event.path, source, previous);
      const localEdit = this.pendingWrites.get(event.oldPath);
      const oldPath = event.oldPath;
      await this.withDocuments([oldPath, event.path], async () => {
        this.documents.move(oldPath, event.path);
        this.checkpoints?.move(oldPath, event.path);
        if (localEdit !== undefined && !await this.captureText(event.path, localEdit)) {
          throw new Error("Could not capture the pending local edit after rename.");
        }
      });
      this.pendingWrites.delete(event.oldPath);
      return;
    }
    if (event.operation === "delete") {
      this.cancelCapture(event.path);
      await this.fileChains.get(event.path);
      const file = this.app.vault.getAbstractFileByPath(event.path);
      if (file) {
        this.remoteTrash.add(file);
        try {
          await this.app.fileManager.trashFile(file);
        } catch (error) {
          this.remoteTrash.delete(file);
          throw error;
        }
      }
      this.observed.delete(event.path);
      this.observedStats.delete(event.path);
      this.pendingWrites.delete(event.path);
      return;
    }
    if (!event.payload) return;
    if (event.kind === "text") {
      const localEdit = this.pendingWrites.get(event.path);
      if (localEdit !== undefined) {
        this.cancelCapture(event.path);
        await this.fileChains.get(event.path);
        if (!await this.captureText(event.path, localEdit)) throw new Error("Could not capture the pending local edit.");
        this.pendingWrites.delete(event.path);
      }
      const payload = event.payload;
      const content = await this.withDocuments([event.path], () => {
        this.documents.import(event.path, payload);
        this.checkpoints?.mark(event.path);
        return this.documents.text(event.path);
      });
      let file = this.app.vault.getAbstractFileByPath(event.path);
      if (file instanceof TFile) await this.app.vault.modify(file, content);
      else if (!file) { await this.ensureParent(event.path); file = await this.app.vault.create(event.path, content); }
      this.rememberRemote(event.path, file, content);
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (view instanceof MarkdownView && view.file?.path === event.path) {
          const editor = view.editor;
          if (editor.getValue() !== content) {
            const cursor = editor.getCursor();
            editor.setValue(content);
            editor.setCursor(cursor);
          }
        }
      }
    } else {
      const response = await this.http(`${this.settings.serverUrl.replace(/\/$/, "")}/api/v1/blobs/${event.payload}?vault=${encodeURIComponent(this.vaultSelector())}`, "GET");
      if (response.status !== 200) throw new Error(`Attachment download failed (HTTP ${response.status})`);
      const bytes = response.bytes;
      const hash = await hashContent(new Uint8Array(bytes));
      if (hash !== event.payload) throw new Error("Attachment integrity check failed");
      let file = this.app.vault.getAbstractFileByPath(event.path);
      if (file instanceof TFile) await this.app.vault.modifyBinary(file, bytes);
      else if (!file) { await this.ensureParent(event.path); file = await this.app.vault.createBinary(event.path, bytes); }
      this.rememberRemote(event.path, file, hash);
    }
    } catch (error) {
      throw new Error(`Could not apply remote ${event.operation} for ${event.path}: ${this.errorMessage(error)}`, { cause: error });
    } finally {
      this.remoteApplying = false;
    }
  }

  private rememberRemote(path: string, file: unknown, content: string) {
    if (!(file instanceof TFile)) return;
    this.observed.set(path, content);
    const { mtime, size } = file.stat;
    this.observedStats.set(path, { mtime, size });
  }

  private async uploadBlob(hash: string, bytes: Uint8Array) {
    const head = await this.http(`${this.settings.serverUrl.replace(/\/$/, "")}/api/v1/blobs/${hash}?vault=${encodeURIComponent(this.vaultSelector())}`, "HEAD");
    if (head.status === 200) return;
    const response = await this.http(`${this.settings.serverUrl.replace(/\/$/, "")}/api/v1/blobs/${hash}?vault=${encodeURIComponent(this.vaultSelector())}`, "PUT", bytes.buffer as ArrayBuffer);
    if (response.status !== 200) throw new Error(`Attachment upload failed (HTTP ${response.status})`);
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
  }

  private report(context: string, error: unknown) {
    console.error("Obsidian Sync Hub", error);
    const detail = this.errorMessage(error);
    const message = `${context}: ${detail}`;
    const safeMessage = this.settings.apiKey ? message.replaceAll(this.settings.apiKey, "[redacted]") : message;
    this.log.write("error", safeMessage);
    new Notice(safeMessage);
  }

  private async readLocal(path: string): Promise<string | null> {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? await this.app.vault.read(file) : null;
  }

  private async ensureParent(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
    }
  }

  setExclusionRules(value: string) {
    this.settings.exclusionRules = value;
    this.ignored = new IgnoreRules(value.split("\n"));
    this.observedStats.clear();
  }

  private persistState(state: Record<string, string>) {
    const data = { settings: { ...this.settings }, state: { ...state }, documentStoreId: this.documentStoreId,
      previousBindings: this.previousBindings };
    this.dataWrite = this.dataWrite.catch(() => undefined).then(() => this.saveData(data));
    return this.dataWrite;
  }

  async saveSettings() {
    await this.persistState(this.store?.snapshot() ?? {});
  }

  private async persistSyncProgress(progress: Pick<Settings, "cursor" | "cursorEventId" | "expectEmpty">) {
    const { cursor, cursorEventId, expectEmpty } = this.settings;
    Object.assign(this.settings, progress);
    try {
      await this.saveSettings();
    } catch (error) {
      Object.assign(this.settings, { cursor, cursorEventId, expectEmpty });
      throw error;
    }
  }

  private async applyConnectionFile() {
    const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/connection.json`;
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(path)) throw new Error("connection.json is missing from the plugin directory.");
    let input: unknown;
    try {
      input = JSON.parse(await adapter.read(path));
    } catch {
      throw new Error("Read a valid connection.json in the plugin directory.");
    }
    if (typeof input !== "object" || input === null || !("serverUrl" in input) || typeof input.serverUrl !== "string" ||
      !("apiKey" in input) || typeof input.apiKey !== "string" || !input.apiKey.trim() ||
      !("vaultId" in input) || typeof input.vaultId !== "string") {
      throw new Error("connection.json needs serverUrl, apiKey, and vaultId.");
    }
    const { serverUrl: url, apiKey: key, vaultId } = input;
    const serverUrl = normalizeServerUrl(url);
    const apiKey = key.trim();
    const vault = (await listRemoteVaults(serverUrl, apiKey))?.find((item) => item.id === vaultId);
    if (!vault) throw new Error("The selected vault is unavailable to this API key.");
    const applied = await this.applyConnection({ serverUrl, apiKey, vaultName: vault.name, vaultId: vault.id },
      vault.cursor, vault.owner, vault.cursor ? "keep-both" : "continue");
    if (!applied) throw new Error("Another connection change is in progress. Try again in a moment.");
    await adapter.remove(path);
    this.log.write("info", `Connected to ${vault.owner}/${vault.name}.`);
  }

  async applyConnection(connection: Connection, remoteCursor: number, owner?: string, initialStrategy?: MergeStrategy | "continue") {
    if (this.switchingConnection) return false;
    this.switchingConnection = true;
    const previousSettings = this.settings;
    const previousBindings = this.previousBindings;
    const previousStoreId = this.documentStoreId;
    let previousState: Record<string, string> | undefined;
    try {
      await this.syncingPromise;
      await this.checkpoints?.flush();
      const settings = this.settings;
      const oldSelector = settings.vaultName.split("/");
      const sameEndpoint = settings.serverUrl.replace(/\/+$/, "") === connection.serverUrl;
      const sameVault = settings.vaultId ? settings.vaultId === connection.vaultId
        : sameEndpoint && oldSelector.at(-1) === connection.vaultName &&
          (oldSelector.length === 2 && owner ? owner === oldSelector[0] : settings.apiKey === connection.apiKey);
      const sameHistory = sameVault && !settings.expectEmpty && settings.cursor <= remoteCursor &&
        (!settings.cursorEventId || await hasRemoteCheckpoint(connection.serverUrl, connection.apiKey,
          connection.vaultId ?? connection.vaultName, settings.cursor, settings.cursorEventId));
      if (sameHistory) {
        previousState = this.store?.snapshot() ?? {};
        this.settings = { ...settings, ...connection };
        await this.persistState(previousState);
        this.historyBlocked = false;
        this.connectRealtime();
        return true;
      }

      if (this.scanning || this.debouncers.size || this.fileChains.size || this.pendingWrites.size) {
        throw new Error("Local changes are being saved. Try applying the connection again in a moment.");
      }
      const fileCount = this.app.vault.getFiles().filter((file) => this.isSyncable(file.path)).length;
      const choice = fileCount ? initialStrategy ?? await this.chooseConnectionStrategy(connection.vaultName, fileCount, remoteCursor) : "continue";
      if (!choice) return false;

      previousState = this.store?.snapshot() ?? {};
      if (settings.serverUrl && settings.vaultName && (settings.cursor || Object.keys(previousState).length)) {
        // Keep pending events and document snapshots associated with their original destination.
        const { checkpoint: _legacyCheckpoint, ...archivedState } = previousState;
        this.previousBindings = [...this.previousBindings, {
          settings: { ...settings, apiKey: "" }, state: archivedState, documentStoreId: this.documentStoreId,
        }];
      }
      this.settings = { ...DEFAULT_SETTINGS, ...connection, deviceId: crypto.randomUUID(),
        exclusionRules: settings.exclusionRules, expectEmpty: remoteCursor === 0 && fileCount > 0,
        initialMerge: choice === "continue" ? undefined : choice };
      this.documentStoreId = this.settings.deviceId;
      await this.persistState({});
      await this.loadState({});
      this.observed.clear();
      this.observedStats.clear();
      this.reconciled = false;
      this.syncCompleted = false;
      this.syncFailed = false;
      this.syncStatus = { text: "Ready to sync.", running: false };
      this.historyBlocked = false;
      this.connectRealtime();
      return true;
    } catch (error) {
      if (previousState && this.settings !== previousSettings) {
        this.settings = previousSettings;
        this.previousBindings = previousBindings;
        this.documentStoreId = previousStoreId;
        await this.loadState(previousState);
        await this.persistState(previousState);
      }
      throw error;
    } finally {
      this.switchingConnection = false;
      this.scheduleSync(0);
    }
  }

  private isLocalOnlyPath(path: string) {
    return [this.app.vault.configDir, ".obsidian", ".trash"].some((directory) => path === directory || path.startsWith(`${directory}/`));
  }

  private isSyncable(path: string) {
    return !this.ignored.ignores(path) && !this.isLocalOnlyPath(path);
  }

  private async publishObsidianConfig(manual: boolean) {
    const now = Date.now();
    if (!this.store || (!manual && now < this.nextConfigScan)) return;
    this.nextConfigScan = now + CONFIG_SCAN_INTERVAL;
    const store = this.store;
    try {
      const published = JSON.parse(await store.get("obsidian-config") ?? "{}");
      const { files, checkpoint } = await readConfigChanges(this.app.vault.adapter, this.app.vault.configDir,
        published, (path) => this.ignored.ignores(path), now);
      if (!Object.keys(files).length) return;
      const endpoint = this.settings.serverUrl.replace(/\/$/, "");
      const response = await this.http(`${endpoint}/api/v1/sync/obsidian-config?vault=${encodeURIComponent(this.vaultSelector())}`,
        "PUT", JSON.stringify(files));
      if (response.status === 404 || response.status === 405) return;
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      await store.set("obsidian-config", JSON.stringify(checkpoint));
      this.configSyncFailed = false;
    } catch (error) {
      if (manual || !this.configSyncFailed) this.log.write("error", `Could not sync Obsidian settings: ${this.errorMessage(error)}`);
      this.configSyncFailed = true;
    }
  }

  private chooseConnectionStrategy(name: string, files: number, remoteCursor: number): Promise<MergeStrategy | "continue" | undefined> {
    return new Promise((resolve) => {
      let choice: MergeStrategy | "continue" | undefined;
      const modal = new Modal(this.app);
      const empty = remoteCursor === 0;
      modal.setTitle(empty ? "Connect to an empty vault?" : "Connect to a different vault history?");
      modal.contentEl.createEl("p", { text: empty ? `${files} local files will be uploaded to ${name}.`
        : `Files unique to either vault are kept. Choose how to handle files with different content at the same path in ${name}.` });
      const controls = new Setting(modal.contentEl)
        .addButton((button) => button.setButtonText("Cancel").onClick(() => modal.close()));
      if (empty) controls.addButton((button) => button.setButtonText("Upload local files").setCta().onClick(() => {
        choice = "continue";
        modal.close();
      }));
      else for (const strategy of ["keep-both", "local", "server"] as const) {
        controls.addButton((button) => {
          button.setButtonText(mergeStrategies[strategy]).onClick(() => { choice = strategy; modal.close(); });
          if (strategy === "keep-both") button.setCta();
        });
      }
      modal.onClose = () => resolve(choice);
      modal.open();
    });
  }

  private async mergeInitialFiles(strategy: MergeStrategy) {
    const remote = new RemoteVaultContents();
    try {
      await this.applyInitialMerge(remote, strategy);
    } finally {
      remote.clear();
    }
  }

  private async applyInitialMerge(remote: RemoteVaultContents, strategy: MergeStrategy) {
    let cursor = 0;
    let cursorEventId: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const response = await this.http(`${this.settings.serverUrl}/api/v1/sync/pull?vault=${encodeURIComponent(this.vaultSelector())}&cursor=${cursor}`, "GET");
      if (response.status !== 200) throw new Error(`Could not load the remote vault (HTTP ${response.status}).`);
      const page = parseSyncPage(response.json, cursor);
      for (const event of page.events) remote.append(event);
      cursor = page.cursor;
      cursorEventId = page.cursorEventId ?? page.events.at(-1)?.eventId ?? cursorEventId;
      hasMore = page.hasMore;
    }

    const files = remote.files().filter(({ path }) => this.isSyncable(path));
    const remotePaths = new Set(files.map(({ path }) => path));
    for (const { path } of files) {
      const parts = path.split("/");
      const local = this.app.vault.getAbstractFileByPath(path);
      if (local && !(local instanceof TFile)) {
        throw new Error(`A local folder occupies ${path}. Move it before retrying.`);
      }
      for (let depth = 1; depth < parts.length; depth++) {
        const parent = parts.slice(0, depth).join("/");
        if (remotePaths.has(parent) || this.app.vault.getAbstractFileByPath(parent) instanceof TFile) {
          throw new Error(`A file occupies the folder path ${parent}. Resolve it before retrying.`);
        }
      }
    }

    for (const event of files) {
      const { path } = event;
      const local = this.app.vault.getAbstractFileByPath(path);
      const text = event.kind === "text";
      const snapshot = text ? remote.snapshot(path) : undefined;
      if (local instanceof TFile) {
        const { mtime, size } = local.stat;
        const localContent = text ? await this.app.vault.read(local) : await this.app.vault.readBinary(local);
        const digest = await hashContent(typeof localContent === "string" ? new TextEncoder().encode(localContent) : new Uint8Array(localContent));
        const identical = text ? localContent === remote.text(path) : digest === event.payload;
        if (identical || strategy === "local") {
          if (identical && sameStats({ mtime, size }, local.stat)) this.rememberRemote(path, local, text ? remote.text(path) : digest);
          if (snapshot) {
            await this.withDocuments([path], () => {
              this.documents.import(path, snapshot);
              this.checkpoints?.mark(path);
            });
          }
          continue;
        }
        if (strategy === "keep-both") await this.saveConflictCopy(path, localContent, digest, remotePaths);
      }
      await this.applyRemote({ ...event, payload: snapshot ?? event.payload });
    }

    await this.checkpoints?.flush();
    this.settings.initialMerge = undefined;
    try {
      await this.persistSyncProgress({ cursor, cursorEventId, expectEmpty: this.settings.expectEmpty });
    } catch (error) {
      this.settings.initialMerge = strategy;
      throw error;
    }
    this.reconciled = true;
    await this.reconcileLocalVault();
  }

  private async saveConflictCopy(path: string, content: string | ArrayBuffer, digest: string, remotePaths: Set<string>) {
    for (let index = 0; ; index++) {
      const copy = conflictCopyPath(path, digest, index);
      if (remotePaths.has(copy)) continue;
      const existing = this.app.vault.getAbstractFileByPath(copy);
      if (existing instanceof TFile) {
        const bytes = await this.app.vault.readBinary(existing);
        if (await hashContent(new Uint8Array(bytes)) === digest) return;
        continue;
      }
      if (existing) continue;
      if (typeof content === "string") await this.app.vault.create(copy, content);
      else await this.app.vault.createBinary(copy, content);
      return;
    }
  }

  private scheduleReconcile() {
    if (this.unloaded || !this.reconciled || this.historyBlocked || !this.vaultSelector() || isOffline()) return;
    clearTimeout(this.scanOnFocus);
    this.scanOnFocus = setTimeout(() => {
      void this.reconcileLocalVault().catch((error) => this.report("Could not scan local files", error));
    }, 500);
  }

  private async reconcileLocalVault() {
    if (this.unloaded || this.switchingConnection || !this.reconciled || this.scanning || this.remoteApplying || isOffline()) return;
    this.scanning = true;
    try {
      for (const file of this.app.vault.getFiles()) {
        if (this.unloaded || this.switchingConnection || isOffline()) break;
        const path = normalizeVaultPath(file.path);
        if (!this.isSyncable(path) || sameStats(this.observedStats.get(path), file.stat)) continue;
        if (this.awaitingInitialization.has(path) || this.fileChains.has(path) || this.debouncers.has(path)) continue;
        await this.serialize(path, () => this.captureFile(file));
      }
    } finally {
      this.scanning = false;
    }
  }

}

class SyncHubSettingTab extends PluginSettingTab {
  private unsubscribeSyncStatus?: () => void;

  constructor(app: App, private readonly plugin: SyncHubPlugin) { super(app, plugin); }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    this.renderConnection(containerEl);
    const status = containerEl.createDiv({ cls: "loro-sync-status" });
    const message = status.createDiv({ cls: "setting-item-description", attr: { role: "status" } });
    const lastSuccess = status.createDiv({ cls: "setting-item-description" });
    const progress = status.createEl("progress", { attr: { "aria-label": "Sync in progress" } });
    const controls = new Setting(containerEl);
    controls.addButton((sync) => {
      this.unsubscribeSyncStatus?.();
      this.unsubscribeSyncStatus = this.plugin.subscribeSyncStatus((state) => {
        message.setText(state.text);
        lastSuccess.setText(state.lastSuccess ? `Last successful sync · ${state.lastSuccess.toLocaleString()}` : "");
        progress.hidden = !state.running;
        sync.setDisabled(state.running);
        sync.setButtonText(state.running ? "Syncing…" : "Sync now");
      });
      sync.onClick(() => void this.plugin.sync(true));
    });
    controls.addButton((button) => button.setButtonText("Open sync log")
      .onClick(() => this.plugin.openSyncLog()));
    new Setting(containerEl).setName("Excluded paths").setDesc("One gitignore-style rule per line. Changes affect future synchronization.").addTextArea((text) => text.setValue(this.plugin.settings.exclusionRules).onChange(async (value) => { this.plugin.setExclusionRules(value); await this.plugin.saveSettings(); }));
  }

  hide() {
    this.unsubscribeSyncStatus?.();
    this.unsubscribeSyncStatus = undefined;
  }

  private renderConnection(container: HTMLElement) {
    const saved = this.plugin.settings;
    let serverInput = saved.serverUrl;
    let key = saved.apiKey;
    let manualName = saved.vaultName.split("/").at(-1) ?? "";
    let revision = 0;
    let vaults: RemoteVault[] | null = null;
    let selected: RemoteVault | undefined;
    let validatedServer = "";
    let loading: ReturnType<typeof setTimeout>;
    let applying = false;

    new Setting(container).setName("Server URL").addText((text) => text.setPlaceholder("https://sync.example.com")
      .setValue(serverInput).onChange((value) => { serverInput = value; refresh(); }));
    new Setting(container).setName("API key").addText((text) => {
      text.inputEl.type = "password";
      text.setValue(key).onChange((value) => { key = value.trim(); refresh(); });
    });
    const target = container.createDiv();
    const status = container.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    const action = new Setting(container);
    let applyButton: ButtonComponent | undefined;
    action.addButton((button) => {
      applyButton = button;
      button.setButtonText("Apply connection").setCta().setDisabled(true).onClick(async () => {
        if (!validatedServer || applying || (vaults !== null && !selected)) return;
        const startedAt = revision;
        applying = true;
        button.setDisabled(true);
        try {
          const snapshot = selected;
          const name = snapshot?.name ?? normalizeName(manualName, "vault");
          const connection = { serverUrl: validatedServer, apiKey: key, vaultName: name, vaultId: snapshot?.id };
          const current = await listRemoteVaults(connection.serverUrl, connection.apiKey);
          if (startedAt !== revision) return;
          const match = current?.find((vault) => snapshot ? vault.id === snapshot.id : vault.name === name);
          if (snapshot && !match) throw new Error("Vault access changed. Refresh the vault list and select again.");
          const cursor = match?.cursor ?? await checkManualVault(connection.serverUrl, connection.apiKey, name);
          if (startedAt !== revision) return;
          if (match) connection.vaultId = match.id;
          if (await this.plugin.applyConnection(connection, cursor, match?.owner)) status.setText("Connection applied.");
        } catch (error) {
          status.setText(error instanceof Error ? error.message : "Could not apply the connection.");
        } finally {
          applying = false;
          updateApply();
        }
      });
    });
    action.addButton((button) => button.setButtonText("Refresh vaults").onClick(() => refresh(0)));
    function updateApply() {
      applyButton?.setDisabled(applying || !validatedServer || (vaults === null ? !manualName.trim() : !selected));
    }

    function refresh(delay = 350) {
      const current = ++revision;
      clearTimeout(loading);
      validatedServer = "";
      selected = undefined;
      target.empty();
      updateApply();
      status.setText(serverInput.trim() && key ? "Loading vaults…" : "Enter the server URL and API key to load vaults.");
      if (!serverInput.trim() || !key) return;
      loading = setTimeout(async () => {
        try {
          const server = normalizeServerUrl(serverInput);
          const result = await listRemoteVaults(server, key);
          if (current !== revision || !target.isConnected) return;
          vaults = result;
          validatedServer = server;
          target.empty();
          if (result === null) {
            status.setText("Vault discovery is unavailable. Enter the vault name.");
            new Setting(target).setName("Vault name").addText((text) => text.setValue(manualName)
              .onChange((value) => { manualName = value; revision++; updateApply(); }));
          } else if (result.length) {
            status.setText("");
            selected = result.find((vault) => saved.vaultId ? vault.id === saved.vaultId
              : vault.name === manualName && (!saved.vaultName.includes("/") || saved.vaultName.startsWith(`${vault.owner}/`)))
              ?? (result.length === 1 ? result[0] : undefined);
            new Setting(target).setName("Vault").addDropdown((list) => {
              list.addOption("", "Select a vault");
              for (const vault of result) list.addOption(vault.id, vault.name);
              list.setValue(selected?.id ?? "").onChange((id) => {
                selected = result.find((vault) => vault.id === id);
                revision++;
                updateApply();
              });
            });
          } else {
            status.setText("This API key has no vault access. Update it on the API keys page.");
          }
          updateApply();
        } catch (error) {
          if (current === revision) status.setText(error instanceof Error ? error.message : "Could not load vaults.");
        }
      }, delay);
    }
    refresh(0);
  }

}
