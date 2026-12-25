import path from "node:path";

/** The folder keeps the first name of the app: installed copies have their database, settings and saved token there. */
export function userDataDir(appData: string): string {
  return path.join(appData, "gnsh-orchestrator");
}
