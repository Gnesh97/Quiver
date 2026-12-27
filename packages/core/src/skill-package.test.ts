import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSkillMd, readSkillDir, resolveInside, SKILL_LIMITS, snapshotSkill } from "./skill-package.js";

const md = (name = "demo") => `---\nname: ${name}\ndescription: Does a thing\n---\n# Body\n\ntext\n`;
const link = process.platform === "win32" ? "junction" : "dir";

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-pkg-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

/** Runs `change` once, right after the reader has checked `file` and before it opens it. */
function afterLstat(file: string, change: () => void): void {
  const lstat = fs.promises.lstat;
  let done = false;
  vi.spyOn(fs.promises, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
    const stat = await lstat(...args);
    if (!done && args[0] === file) {
      done = true;
      change();
    }
    return stat;
  }) as typeof lstat);
}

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

  it("counts a file that starts with #! as a script", async () => {
    expect((await readSkillDir(write("s", { "SKILL.md": md(), "tools/run": "#!/bin/sh\necho hi\n" }))).hasScripts).toBe(true);
    expect((await readSkillDir(write("t", { "SKILL.md": md(), "a.md": "Start with\n#!/bin/sh\n" }))).hasScripts).toBe(false);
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

  it("refuses a dot folder, which a CLI may load by itself, but not a dot file", async () => {
    const nested = write("nested", { "SKILL.md": md(), ".claude/skills/bar/SKILL.md": md("bar") });
    await expect(readSkillDir(nested)).rejects.toThrow(/dot.*\.claude/);
    await expect(snapshotSkill(nested, path.join(tmp, "snap"))).rejects.toThrow(/dot/);
    await expect(readSkillDir(write("deeper", { "SKILL.md": md(), "ref/.agents/a.md": "a" }))).rejects.toThrow(/ref\/\.agents/);
    const stray = write("stray", { "SKILL.md": md(), ".DS_Store": "x", "ref/.gitkeep": "" });
    expect((await readSkillDir(stray)).name).toBe("demo");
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
    const many = Object.fromEntries(Array.from({ length: SKILL_LIMITS.files }, (_, i) => [`f${i}.txt`, "x"]));
    await expect(readSkillDir(write("many", { "SKILL.md": md(), ...many }))).rejects.toThrow(/500 files/);
    await expect(readSkillDir(write("md", { "SKILL.md": md() + "x".repeat(SKILL_LIMITS.skillMd) }))).rejects.toThrow(/SKILL\.md.*256 KB/);
    await expect(readSkillDir(write("big", { "SKILL.md": md(), "a.bin": Buffer.alloc(SKILL_LIMITS.file + 1) })))
      .rejects.toThrow(/a\.bin.*5 MB/);
    const full = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.bin`, Buffer.alloc(SKILL_LIMITS.file)]));
    await expect(readSkillDir(write("total", { "SKILL.md": md(), ...full }))).rejects.toThrow(/20 MB/);
    await expect(readSkillDir(write("deep", { "SKILL.md": md(), "a/b/c/d/e/f/g/h/i/j/k.txt": "x" }))).rejects.toThrow(/deep/);
    expect((await readSkillDir(write("ok", { "SKILL.md": md(), "a/b/c/d/e/f/g/h/i/j.txt": "x" }))).files).toHaveLength(2);
  });

  it("reads a large skill whole", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, "a");
    const files = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`ref/f${i}.md`, "x"]));
    const pkg = await readSkillDir(write("large", { "SKILL.md": md() + "x".repeat(100 * 1024), "data.bin": big, ...files }));
    expect(pkg.files).toHaveLength(82);
    expect(pkg.files.find((file) => file.path === "data.bin")?.bytes).toBe(big.length);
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

  it.skipIf(process.platform === "win32")("a snapshot keeps execute bits", async () => {
    const dir = write("s", { "SKILL.md": md(), "scripts/run": "x" });
    fs.chmodSync(path.join(dir, "scripts", "run"), 0o755);
    const snap = await snapshotSkill(dir, path.join(tmp, "snap"));
    expect(fs.statSync(path.join(snap.dir, "scripts", "run")).mode & 0o100).toBe(0o100);
    expect(fs.statSync(path.join(snap.dir, "SKILL.md")).mode & 0o111).toBe(0);
  });

  it("refuses a file replaced between the check and the read", async () => {
    const dir = write("s", { "SKILL.md": md(), "a.md": "a" });
    const other = write("outside", { "secret.txt": "s" });
    const file = path.join(dir, "a.md");
    afterLstat(file, () => fs.renameSync(path.join(other, "secret.txt"), file));
    await expect(readSkillDir(dir)).rejects.toThrow(/changed/);
  });

  it("refuses a file whose folder became a link between the check and the read", async () => {
    const dir = write("s", { "SKILL.md": md(), "ref/a.md": "a" });
    const moved = path.join(tmp, "moved");
    // The same file, so only its real path gives the swap away.
    afterLstat(path.join(dir, "ref", "a.md"), () => {
      fs.renameSync(path.join(dir, "ref"), moved);
      fs.symlinkSync(moved, path.join(dir, "ref"), link);
    });
    await expect(readSkillDir(dir)).rejects.toThrow(/changed/);
  });

  it("limits the bytes actually read, not the size seen before", async () => {
    const dir = write("s", { "SKILL.md": md(), "a.bin": "a" });
    const file = path.join(dir, "a.bin");
    afterLstat(file, () => fs.appendFileSync(file, Buffer.alloc(SKILL_LIMITS.file)));
    await expect(readSkillDir(dir)).rejects.toThrow(/a\.bin.*5 MB/);
  });

  it("replaces a snapshot folder that does not hold its hash", async () => {
    const dir = write("s", { "SKILL.md": md(), "ref/a.md": "good" });
    const snapshots = path.join(tmp, "snap");
    const { hash } = await readSkillDir(dir);
    const target = write(path.join("snap", hash), { "SKILL.md": md(), "ref/a.md": "bad" });
    await snapshotSkill(dir, snapshots);
    expect((await readSkillDir(target)).hash).toBe(hash);

    // A link is not a snapshot, even when what it points at matches.
    fs.rmSync(target, { recursive: true });
    fs.symlinkSync(dir, target, link);
    await snapshotSkill(dir, snapshots);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect((await readSkillDir(dir)).hash).toBe(hash);
    expect(fs.readdirSync(snapshots)).toEqual([hash]);
  });

  it("checks what is there after a failed rename", async () => {
    const dir = write("s", { "SKILL.md": md() });
    const { hash } = await readSkillDir(dir);
    vi.spyOn(fs.promises, "rename").mockImplementation(async () => {
      write(path.join("snap", hash), { "SKILL.md": md("other") });
      throw new Error("rename failed");
    });
    await expect(snapshotSkill(dir, path.join(tmp, "snap"))).rejects.toThrow(/rename failed/);
  });

  // Only a case-sensitive file system can hold both names.
  it.skipIf(process.platform !== "linux")("refuses two names that differ only in case", async () => {
    await expect(readSkillDir(write("s", { "SKILL.md": md(), "a.md": "a", "A.md": "b" }))).rejects.toThrow(/case/);
    await expect(readSkillDir(write("d", { "SKILL.md": md(), "ref/a": "a", "Ref/b": "b" }))).rejects.toThrow(/case/);
  });

  it("writes new files only and refuses a copy that differs", async () => {
    const dir = write("s", { "SKILL.md": md(), "a.md": "a" });
    const writeFile = fs.promises.writeFile;
    const flags: unknown[] = [];
    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file, data, options) => {
      flags.push((options as { flag?: string } | undefined)?.flag);
      await writeFile(file, String(file).endsWith("a.md") ? "other" : data);
    });
    const snapshots = path.join(tmp, "snap");
    await expect(snapshotSkill(dir, snapshots)).rejects.toThrow(/copy/);
    expect(flags).toEqual(["wx", "wx"]);
    expect(fs.readdirSync(snapshots)).toEqual([]);
  });

  it("refuses the console device names too", () => {
    const dir = write("s", { "SKILL.md": md() });
    for (const rel of ["CONIN$", "conout$.txt", "com\u00b9", "COM\u00b2.md", "lpt\u00b3"]) {
      expect(() => resolveInside(dir, rel), rel).toThrow();
    }
  });

  it("keeps the file's text out of YAML errors and warnings", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    parseSkillMd("---\nname: a\ndescription: !secret value\n---\n");
    expect(warn).not.toHaveBeenCalled();
    let error: unknown;
    try {
      parseSkillMd("---\nname: [\n---\n");
    } catch (err: unknown) {
      error = err;
    }
    expect((error as Error).message).toMatch(/YAML/);
    expect((error as Error).cause).toBeUndefined();
  });

  it("counts more kinds of files as scripts", async () => {
    const names = ["Scripts/run", "a.lnk", "a.reg", "a.vbe", "a.JSE", "a.wsh", "a.msc"];
    for (const [i, name] of names.entries()) {
      expect((await readSkillDir(write(`s${i}`, { "SKILL.md": md(), [name]: "x" }))).hasScripts, name).toBe(true);
    }
  });

  it("refuses more than 1000 files and folders", async () => {
    const dir = write("s", { "SKILL.md": md() });
    for (let i = 0; i < 999; i++) fs.mkdirSync(path.join(dir, `d${i}`));
    expect((await readSkillDir(dir)).files).toHaveLength(1);
    fs.mkdirSync(path.join(dir, "one-more"));
    await expect(readSkillDir(dir)).rejects.toThrow(/1000/);
  });

  it("quotes file names in errors", () => {
    expect(() => resolveInside(tmp, "a\nb")).toThrow('"a\\nb"');
  });
});

describe("skill text and names that would break a prompt", () => {
  it("refuses a NUL in the description or the body", () => {
    const md = (about: string, body: string) => `---\nname: n\ndescription: ${about}\n---\n${body}\n`;
    expect(() => parseSkillMd(md("About", "a\u0000b"))).toThrow(/NUL/);
    expect(() => parseSkillMd(md('"a\\0b"', "Body"))).toThrow(/NUL/);
  });

  it("refuses Unicode line breaks in a file name", () => {
    for (const code of [0x85, 0x2028, 0x2029]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-break-"));
      try {
        expect(() => resolveInside(root, `a${String.fromCharCode(code)}b.md`)).toThrow(/safe path/);
      } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
});
