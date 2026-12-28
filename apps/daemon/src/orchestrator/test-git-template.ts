import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorktreeManager } from "@acp/core";

const repoTemplates = new Map<string, string>();
const githubTemplates = new Map<string, { repo: string; bare: string }>();
const createdRoots: string[] = [];

process.once("exit", () => {
  for (const dir of createdRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best-effort cleanup of worker-scoped template repos.
    }
  }
});

const gitCleanEnv = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_SSH_COMMAND: "",
      FAKE_SSH_REPO: ""
    }
  });

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(from, to);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else {
      fs.copyFileSync(from, to);
    }
  }
}

function writeLocalGitConfig(repoDir: string): void {
  fs.appendFileSync(
    path.join(repoDir, ".git", "config"),
    `[user]\n\temail = t@example.com\n\tname = T\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n`
  );
}

/**
 * Memoizes an initialized + committed git repository per worker process and copies it to `destDir`.
 * Eliminates repeated `git init`, `git config`, `git add`, and `git commit` subprocesses on Windows.
 */
export function copyTemplateRepo(
  destDir: string,
  opts: { mainBranch?: string; files?: Record<string, string>; hooksPathLocal?: boolean } = {}
): void {
  const mainBranch = opts.mainBranch ?? "main";
  const files = opts.files ?? { "README.md": "init\n" };
  const key = JSON.stringify({ mainBranch, files });
  let tpl = repoTemplates.get(key);
  if (!tpl) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "acp-tpl-repo-"));
    createdRoots.push(root);
    tpl = path.join(root, "repo");
    fs.mkdirSync(tpl);
    gitCleanEnv(tpl, "init", "-q", "-b", mainBranch);
    writeLocalGitConfig(tpl);
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(tpl, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    gitCleanEnv(tpl, "add", ".");
    gitCleanEnv(tpl, "commit", "-qm", "init");
    repoTemplates.set(key, tpl);
  }
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  copyDirSync(tpl, destDir);
  if (opts.hooksPathLocal) {
    const hooksPath = path.join(destDir, ".git", "hooks").replace(/\\/g, "/");
    fs.appendFileSync(path.join(destDir, ".git", "config"), `[core]\n\thooksPath = ${hooksPath}\n`);
  }
}

/**
 * Memoizes a committed `(repo, bare)` pair with `origin` pointing at `git@github.com:acme/app.git`.
 * Pushes via local path during template creation so no `fake-ssh` invocation is needed per test.
 */
export function copyTemplateGithubRepos(
  repoDir: string,
  bareDir: string,
  opts: { mainBranch: string; acpYaml: string }
): void {
  const key = JSON.stringify(opts);
  let pair = githubTemplates.get(key);
  if (!pair) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "acp-tpl-gh-"));
    createdRoots.push(root);
    const tplRepo = path.join(root, "repo");
    const tplBare = path.join(root, "origin.git");
    fs.mkdirSync(tplRepo);
    gitCleanEnv(tplRepo, "init", "-q", "-b", opts.mainBranch);
    writeLocalGitConfig(tplRepo);
    fs.writeFileSync(path.join(tplRepo, ".acp.yaml"), opts.acpYaml);
    gitCleanEnv(tplRepo, "add", ".");
    gitCleanEnv(tplRepo, "commit", "-qm", "init");
    gitCleanEnv(root, "init", "-q", "--bare", tplBare);
    gitCleanEnv(tplRepo, "push", "-q", tplBare, opts.mainBranch);
    fs.appendFileSync(
      path.join(tplRepo, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:acme/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` +
        `[branch "${opts.mainBranch}"]\n\tremote = origin\n\tmerge = refs/heads/${opts.mainBranch}\n`
    );
    gitCleanEnv(tplRepo, "update-ref", `refs/remotes/origin/${opts.mainBranch}`, "HEAD");
    pair = { repo: tplRepo, bare: tplBare };
    githubTemplates.set(key, pair);
  }
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  copyDirSync(pair.repo, repoDir);
  copyDirSync(pair.bare, bareDir);
}

/**
 * Filesystem-only `WorktreeManager` stub for orchestrator tests that do not test git semantics.
 */
export function createStubWorktreeManager(): WorktreeManager {
  const stub = Object.create(WorktreeManager.prototype) as Record<string, unknown>;
  stub.validateRepo = async (repoPath: string) => fs.realpathSync.native(repoPath);
  stub.detectDefaultBranch = async () => "main";
  stub.isDirty = async () => false;
  stub.createWorktree = async ({
    repoPath,
    taskId,
    worktreeRoot
  }: {
    repoPath: string;
    baseBranch?: string;
    taskId: string;
    worktreeRoot: string;
  }) => {
    const worktreePath = path.join(worktreeRoot, taskId);
    fs.mkdirSync(worktreePath, { recursive: true });
    const readme = path.join(repoPath, "README.md");
    if (fs.existsSync(readme)) fs.copyFileSync(readme, path.join(worktreePath, "README.md"));
    return { worktreePath, branchName: `acp/${taskId}` };
  };
  stub.removeWorktree = async (_repoPath: string, worktreePath: string) => {
    fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  };
  stub.getDiff = async () => "";
  stub.pruneWorktrees = async () => {};
  return stub as unknown as WorktreeManager;
}
