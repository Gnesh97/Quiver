import fs from "node:fs";
import path from "node:path";

/**
 * An AppImage started with --appimage-extract-and-run (for systems without FUSE) deletes its files when the app exits.
 * The daemon outlives the app and starts more programs from the sidecar, so it gets a copy that stays.
 */
export function persistentSidecar(source: string, userData: string, version: string): string {
  if (!source.split(path.sep).some((part) => part.startsWith("appimage_extracted_"))) return source;
  const target = path.join(userData, `sidecar-${version}`);
  if (fs.existsSync(target)) return target;
  // Renamed when complete, so an interrupted copy is never used.
  const temp = `${target}.${process.pid}.tmp`;
  fs.cpSync(source, temp, { recursive: true, verbatimSymlinks: true });
  try {
    fs.renameSync(temp, target);
  } catch (err: unknown) {
    fs.rmSync(temp, { recursive: true, force: true });
    // Another instance of the app was faster.
    if (!fs.existsSync(target)) throw err;
  }
  return target;
}

/** Only once a daemon of this version runs: an older daemon still uses its own copy. */
export function removeOldSidecars(userData: string, version: string): void {
  for (const name of fs.readdirSync(userData)) {
    if (name.startsWith("sidecar-") && !name.startsWith(`sidecar-${version}`)) {
      fs.rmSync(path.join(userData, name), { recursive: true, force: true });
    }
  }
}
