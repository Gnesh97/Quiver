import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSkillMd, readSkillDir, resolveInside, snapshotSkill } from "./skill-package.js";

const md = (name = "demo") => `---\nname: ${name}\ndescription: Does a thing\n---\n# Body\n\ntext\n`;
const link = process.platform === "win32" ? "junction" : "dir";

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-pkg-")); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function write(root: string, files: Record<string, string | Buffer>): string {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(tmp, root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return path.join(tmp, root);
}

describe("skill package", () => {
  it("reads a file saved with BOM and CRLF", async () => {
    const dir = write("s", { "SKILL.md": "\uFEFF" + md().replaceAll("\n", "\r\n"), "scripts/run.ps1": "exit 0" });
    const pkg = await readSkillDir(dir);
    expect(pkg).toMatchObject({ name: "demo", description: "Does a thing", body: "# Body\n\ntext", hasScripts: true });
    expect(pkg.files).toEqual([
      { path: "SKILL.md", bytes: fs.statSync(path.join(dir, "SKILL.md")).size },
      { path: "scripts/run.ps1", bytes: 6 },
    ]);
    expect((await readSkillDir(write("p", { "SKILL.md": md(), "ref/a.md": "a" }))).hasScripts).toBe(false);
  });

  it("refuses a name with a space or a reserved Windows name", async () => {
    for (const name of ["my skill", "con", "lpt1", "Demo", "-a", "a".repeat(65)]) {
      expect(() => parseSkillMd(md(name)), name).toThrow(/name/);
    }
    expect(parseSkillMd(md("console")).name).toBe("console");
    expect(() => parseSkillMd("# no frontmatter")).toThrow(/frontmatter/);
    expect(() => parseSkillMd("---\nname: a\n---\n")).toThrow(/description/);
    expect(() => parseSkillMd("---\ndescription: d\n---\n")).toThrow(/name/);
    expect(() => parseSkillMd(`---\nname: a\ndescription: ${"d".repeat(1025)}\n---\n`)).toThrow(/description/);
    expect(() => parseSkillMd("---\nname: [\n---\n")).toThrow(/YAML/);
    await expect(readSkillDir(write("r", { "SKILL.md": md(), "nul.txt": "x" }))).rejects.toThrow(/nul\.txt/);
    await expect(readSkillDir(write("m", { "skill.txt": "x" }))).rejects.toThrow(/SKILL\.md/);
  });

  it("refuses a link inside the package", async () => {
    const outside = write("outside", { "secret.txt": "s" });
    const dir = write("s", { "SKILL.md": md() });
    fs.symlinkSync(outside, path.join(dir, "ref"), link);
    await expect(readSkillDir(dir)).rejects.toThrow(/link/);
    await expect(snapshotSkill(dir, path.join(tmp, "snap"))).rejects.toThrow(/link/);
    // The skill folder itself may be a link: CLI skill folders often are.
    const real = write("real", { "SKILL.md": md() });
    fs.symlinkSync(real, path.join(tmp, "alias"), link);
    expect((await readSkillDir(path.join(tmp, "alias"))).name).toBe("demo");
  });

  it("refuses paths that leave the skill", () => {
    const outside = write("outside", { "secret.txt": "s" });
    const dir = write("s", { "SKILL.md": md(), "ref/a.md": "a" });
    fs.symlinkSync(outside, path.join(dir, "out"), link);
    fs.symlinkSync(path.join(dir, "ref"), path.join(dir, "in"), link);
    const bad = ["", "/etc/passwd", "C:/x", "../x", "ref/../../x", "ref\\a.md", "a:stream", "a.", "a ",
      "con", "ref/NUL.md", "ref//a.md", "./a", "out/secret.txt", "out", "out/missing"];
    for (const rel of bad) expect(() => resolveInside(dir, rel), rel).toThrow();
    for (const rel of ["SKILL.md", "ref/a.md", "in/a.md", "new/file.md"]) {
      expect(resolveInside(dir, rel)).toBe(path.join(dir, ...rel.split("/")));
    }
  });

  it("refuses too many or too large files", async () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}.txt`, "x"]));
    await expect(readSkillDir(write("many", { "SKILL.md": md(), ...many }))).rejects.toThrow(/50 files/);
    await expect(readSkillDir(write("md", { "SKILL.md": md() + "x".repeat(64 * 1024) }))).rejects.toThrow(/SKILL\.md/);
    await expect(readSkillDir(write("big", { "SKILL.md": md(), "a.bin": Buffer.alloc(256 * 1024 + 1) })))
      .rejects.toThrow(/a\.bin/);
    const full = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.bin`, Buffer.alloc(256 * 1024)]));
    await expect(readSkillDir(write("total", { "SKILL.md": md(), ...full }))).rejects.toThrow(/1 MB/);
    await expect(readSkillDir(write("deep", { "SKILL.md": md(), "a/b/c/d/e.txt": "x" }))).rejects.toThrow(/deep/);
    expect((await readSkillDir(write("ok", { "SKILL.md": md(), "a/b/c/d.txt": "x" }))).files).toHaveLength(2);
  });

  it("gives the same hash on both line-ending-preserving copies", async () => {
    const files = { "SKILL.md": md().replaceAll("\n", "\r\n"), "ref/a.md": "a\r\n" };
    const first = await readSkillDir(write("one", files));
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await readSkillDir(write("two", files))).hash).toBe(first.hash);
    // Raw bytes: other line endings, or another file name, are another package.
    expect((await readSkillDir(write("lf", { ...files, "ref/a.md": "a\n" }))).hash).not.toBe(first.hash);
    expect((await readSkillDir(write("mv", { "SKILL.md": files["SKILL.md"], "ref/b.md": "a\r\n" }))).hash)
      .not.toBe(first.hash);
  });

  it("a snapshot keeps the old content after the source changes", async () => {
    const dir = write("s", { "SKILL.md": md(), "ref/a.md": "old" });
    const snapshots = path.join(tmp, "data", "skill-snapshots");
    const snap = await snapshotSkill(dir, snapshots);
    expect(snap).toEqual({ hash: (await readSkillDir(dir)).hash, dir: path.join(snapshots, snap.hash) });
    expect(await snapshotSkill(dir, snapshots)).toEqual(snap);
    fs.writeFileSync(path.join(dir, "ref", "a.md"), "new");
    const next = await snapshotSkill(dir, snapshots);
    expect(next.hash).not.toBe(snap.hash);
    expect(fs.readFileSync(path.join(snap.dir, "ref", "a.md"), "utf8")).toBe("old");
    expect(fs.readdirSync(snapshots).sort()).toEqual([snap.hash, next.hash].sort());
  });
});
