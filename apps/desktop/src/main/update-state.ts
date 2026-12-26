// What the window is told about updates. Types only: the renderer imports this file too.
export type UpdateStatus =
  | "idle" | "checking" | "available" | "downloading" | "downloaded" | "manual-download" | "up-to-date" | "error" | "busy-deferred";

/** What did not work. The renderer words it. */
export type UpdateProblem = "check" | "download" | "stop" | "blocked" | "install";

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  /** The newer version, once one is known. */
  version: string | null;
  /** Only while downloading. */
  percent: number | null;
  problem: UpdateProblem | null;
  autoCheck: boolean;
  /** The user put this version off. */
  dismissed: boolean;
}
