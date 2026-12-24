import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { persistentSidecar, removeOldSidecars } from "./sidecar.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

it("copies the sidecar only out of an extracted AppImage and drops the copies of other versions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-sidecar-"));
  dirs.push(dir);
  const userData = path.join(dir, "user");
  const source = path.join(dir, "appimage_extracted_1a2b", "resources", "sidecar");
  fs.mkdirSync(path.join(source, "daemon"), { recursive: true });
  fs.mkdirSync(path.join(userData, "data"), { recursive: true });
  fs.writeFileSync(path.join(source, "daemon", "index.js"), "one");

  const mounted = path.join(dir, ".mount_gnsh", "resources", "sidecar");
  expect(persistentSidecar(mounted, userData, "1.0.0")).toBe(mounted);

  const old = persistentSidecar(source, userData, "1.0.0");
  const current = persistentSidecar(source, userData, "1.1.0");
  expect(persistentSidecar(source, userData, "1.1.0")).toBe(current);
  fs.rmSync(path.join(dir, "appimage_extracted_1a2b"), { recursive: true });
  expect(fs.readFileSync(path.join(current, "daemon", "index.js"), "utf8")).toBe("one");

  removeOldSidecars(userData, "1.1.0");
  expect(fs.existsSync(old)).toBe(false);
  expect(fs.readdirSync(userData).sort()).toEqual(["data", "sidecar-1.1.0"]);
});
