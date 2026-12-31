import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { listRepoFiles, rankPaths, repoFileRefs } from "./file-search.js";

it("classifies dropped paths using their real locations and workspace deny rules", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "file-refs-"));
  try {
    const root = path.join(temp, "repo");
    const folder = path.join(temp, "repo-other");
    const file = path.join(root, "src", "a.ts");
    const secret = path.join(root, ".env");
    const denied = path.join(root, "private.txt");
    const outside = path.join(folder, "b.ts");
    const link = path.join(root, "link");
    const linkedFile = path.join(link, "b.ts");
    const missing = path.join(root, "missing.ts");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(folder);
    for (const target of [file, secret, denied, outside]) fs.writeFileSync(target, "");
    fs.symlinkSync(folder, link, process.platform === "win32" ? "junction" : "dir");
    execFileSync("git", ["init", "-b", "main"], { cwd: root });
    execFileSync("git", ["add", "src/a.ts"], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "add source"], { cwd: root });

    expect(await repoFileRefs(root, [file, secret, denied, outside, folder, linkedFile, missing], ["private.txt"], "main"))
      .toEqual({
        refs: ["@src/a.ts"],
        outside: [outside, linkedFile],
        refused: [
          { path: secret, reason: "private" },
          { path: denied, reason: "private" },
          { path: folder, reason: "folder_outside" },
          { path: missing, reason: "missing" }
        ]
      });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

it("ranks filename matches before path matches and demotes hidden paths", () => {
  const paths = ["src/app.ts", "src/app.test.ts", "docs/happy.md", ".github/app.yml", "a/p/p.ts"];
  expect(rankPaths(paths, "app", 3)).toEqual(["src/app.ts", "src/app.test.ts", "docs/happy.md"]);
  expect(rankPaths(paths, ".github", 1)).toEqual([".github/app.yml"]);
  expect(rankPaths(paths, "zzz", 5)).toEqual([]);
  expect(rankPaths(["a/p/p.ts", "app/index.ts", "happy.md", "src/app.ts"], "APP", 4))
    .toEqual(["src/app.ts", "happy.md", "app/index.ts", "a/p/p.ts"]);
});

it("lists existing tracked and new files subject to Git ignores and deny rules", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "file-search-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
    fs.mkdirSync(path.join(root, "src"));
    for (const file of ["src/app.ts", "src/old file.ts", ".env", "ignored.txt", "private.txt", "new file.ts"]) {
      fs.writeFileSync(path.join(root, file), "");
    }
    execFileSync("git", ["add", "-f", "src/app.ts", "src/old file.ts", ".env"], { cwd: root });
    fs.unlinkSync(path.join(root, "src/old file.ts"));
    const files = await listRepoFiles(root, ["private.txt"]);
    expect([...files].sort()).toEqual([".gitignore", "new file.ts", "src/app.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
