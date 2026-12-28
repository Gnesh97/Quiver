// Shared by the checkpoints test files, which are split so that they run in parallel.
import fs from "node:fs";
import path from "node:path";
import type { Task } from "@acp/shared";
import { git, setup } from "./merge-queue.test.setup.js";

export type Harness = Awaited<ReturnType<typeof setup>>;
export const setupWithCheckpoints = (opts: Parameters<typeof setup>[0] = {}) => setup({ ...opts, withCheckpoints: true });

export const source = (lines: string[]) => ['const fs = require("fs");', ...lines].join("\n");
export const writes = (files: Record<string, string>) => () =>
  source(["console.log(\"writing\");", ...Object.entries(files).map(([rel, text]) =>
    `fs.mkdirSync(require("path").dirname(${JSON.stringify(rel)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(rel)}, ${JSON.stringify(text)});`)]);
/** Writes work.txt, then runs until <dir>/gate exists. */
export const waits = (dir: string) => source([
  'fs.writeFileSync("work.txt", "work\\n");',
  `setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(dir, "gate"))})) process.exit(0); }, 20);`
]);

export async function run(h: Harness): Promise<Task> {
  const { task } = await h.orchestrator.startTask(h.workspace, "do it");
  await h.waitForStatus(task, "ready_to_merge");
  return h.repo.getTask(task.id)!;
}

export const tree = (h: Harness, commit: string) => git(h.root, "ls-tree", "-r", "--name-only", commit).trim().split("\n");
/** Ignored in the user's checkout, so that it does not make the repository dirty. */
export const privateFile = (h: Harness, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(h.root, rel)), { recursive: true });
  fs.writeFileSync(path.join(h.root, rel), text);
  fs.appendFileSync(path.join(h.root, ".git", "info", "exclude"), `${rel.split("/")[0]}\n`);
};

export const refs = (h: Harness, taskId: string) =>
  git(h.root, "for-each-ref", "--format=%(refname)", `refs/acp/checkpoints/${taskId}`).split("\n").filter(Boolean);
