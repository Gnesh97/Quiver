import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { ProvidersFileSchema, type ProviderMembershipConfig, type ProvidersFile } from "@acp/shared";

export class ProvidersConfigLoader {
  private current: ProvidersFile;
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly filePath: string) {
    this.current = this.readAndValidate();
  }

  private readAndValidate(): ProvidersFile {
    try {
      return ProvidersFileSchema.parse(parse(fs.readFileSync(this.filePath, "utf8")) as unknown);
    } catch (err: unknown) {
      throw new Error(`Invalid providers file ${this.filePath}: ${(err as Error).message}`, { cause: err });
    }
  }

  getConfig(): ProvidersFile {
    return this.current;
  }

  getMembership(id: string): ProviderMembershipConfig | null {
    return this.current.memberships.find((m) => m.id === id) ?? null;
  }

  reload(): boolean {
    try {
      this.current = this.readAndValidate();
      return true;
    } catch {
      return false;
    }
  }

  startWatching(onReload?: (config: ProvidersFile) => void): void {
    this.close();
    // The long name: on Windows a change in a folder watched by its 8.3 short name aborts the whole process.
    const dir = fs.realpathSync.native(path.dirname(this.filePath));
    const base = path.basename(this.filePath);
    this.watcher = fs.watch(dir, (_event, filename) => {
      if (filename && String(filename) !== base) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.reload() && onReload) onReload(this.current);
      }, 150);
    });
  }

  close(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.watcher?.close();
    this.watcher = null;
  }
}
