import { configObject, hashContent } from "@sync-hub/protocol";
import type { DataAdapter } from "obsidian";

type SnapshotAdapter = Pick<DataAdapter, "exists" | "mkdir" | "process" | "read" | "remove" | "rename" | "write">;

const LEGACY_PREFIX = "document:";

export class SnapshotFiles {
  private readonly directory: string;

  constructor(private readonly adapter: SnapshotAdapter, private readonly root: string, storeId: string) {
    this.directory = `${root}/${storeId}`;
  }

  async migrate(state: Record<string, string>) {
    const legacy = Object.keys(state).filter((key) => key.startsWith(LEGACY_PREFIX));
    if (!legacy.length) return false;
    for (const key of legacy) await this.write(key.slice(LEGACY_PREFIX.length), state[key]!);
    for (const key of legacy) delete state[key];
    return true;
  }

  async read(path: string): Promise<string | undefined> {
    const file = await this.file(path);
    if (!await this.adapter.exists(file)) return;
    const stored = configObject(JSON.parse(await this.adapter.read(file)));
    if (stored?.path !== path || typeof stored.snapshot !== "string" || !stored.snapshot) {
      throw new Error(`Invalid document snapshot: ${file}`);
    }
    return stored.snapshot;
  }

  async write(path: string, snapshot: string) {
    const file = await this.file(path);
    const contents = JSON.stringify({ path, snapshot });
    if (await this.adapter.exists(file)) {
      await this.adapter.process(file, () => contents);
      return;
    }
    if (!await this.adapter.exists(this.root)) await this.adapter.mkdir(this.root);
    if (!await this.adapter.exists(this.directory)) await this.adapter.mkdir(this.directory);
    const temporary = `${file}.tmp`;
    await this.adapter.write(temporary, contents);
    await this.adapter.rename(temporary, file);
  }

  async remove(path: string) {
    const file = await this.file(path);
    if (await this.adapter.exists(file)) await this.adapter.remove(file);
  }

  private async file(path: string) {
    const hash = await hashContent(new TextEncoder().encode(path));
    return `${this.directory}/${hash}.loro`;
  }
}

export class DocumentCheckpoints {
  private readonly dirty = new Map<string, boolean>();
  private readonly flushing = new Map<string, boolean>();
  private timer?: ReturnType<typeof setTimeout>;
  private writing = Promise.resolve();

  constructor(
    private readonly files: SnapshotFiles,
    private readonly snapshot: (path: string) => string | undefined,
    private readonly report: (error: unknown) => void,
    private readonly onFlush?: () => void,
  ) {}

  isDirty(path: string): boolean {
    return this.dirty.has(path) || this.flushing.has(path);
  }

  async read(path: string) {
    const removed = () => (this.dirty.get(path) ?? this.flushing.get(path)) === false;
    if (removed()) return;
    const snapshot = await this.files.read(path);
    if (!removed()) return snapshot;
  }

  mark(path: string) {
    this.dirty.set(path, true);
    this.schedule();
  }

  move(oldPath: string, newPath: string) {
    if (oldPath === newPath) return;
    this.dirty.set(oldPath, false);
    this.mark(newPath);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const writing = this.writing.catch(() => undefined).then(async () => {
      // Write destination snapshots before removing the source of a rename.
      const batch = [...this.dirty].sort((a, b) => Number(b[1]) - Number(a[1]));
      for (const [path, write] of batch) this.flushing.set(path, write);
      this.dirty.clear();
      try {
        for (const [path, write] of batch) {
          if (write) {
            const snapshot = this.snapshot(path);
            if (snapshot) await this.files.write(path, snapshot);
          } else {
            await this.files.remove(path);
          }
          this.flushing.delete(path);
        }
      } catch (error) {
        for (const [path, write] of this.flushing) {
          if (!this.dirty.has(path)) this.dirty.set(path, write);
        }
        throw error;
      } finally {
        this.flushing.clear();
        if (batch.length) this.onFlush?.();
      }
    });
    this.writing = writing;
    await writing;
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      void this.flush().catch(this.report);
    }, 1000);
  }
}
