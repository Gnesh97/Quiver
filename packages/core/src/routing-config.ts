import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { RoutingFileSchema, type RoutingFile } from "@acp/shared";

export class RoutingConfigLoader {
  private current: RoutingFile;
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly filePath: string) {
    this.current = this.readAndValidate();
  }

  private readAndValidate(): RoutingFile {
    try {
      return RoutingFileSchema.parse(parse(fs.readFileSync(this.filePath, "utf8")) as unknown);
    } catch (err: unknown) {
      throw new Error(`Invalid routing file ${this.filePath}: ${(err as Error).message}`, { cause: err });
    }
  }

  getConfig(): RoutingFile {
    return this.current;
  }

  reload(): boolean {
    try {
      this.current = this.readAndValidate();
      return true;
    } catch {
      return false;
    }
  }

  startWatching(onReload?: (config: RoutingFile) => void): void {
    this.close();
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    this.watcher = fs.watch(dir, (_event, filename) => {
      if (filename && String(filename) !== base) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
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
