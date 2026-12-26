import { describe, expect, it } from "vitest";
import type { SkillInstallRequest } from "@acp/shared";
import { existsText, fileSize, filesRead, importFailure, installedText, mergePending, NOT_TEXT, openInstalls, scopeChoices, scriptsNote, unreadableNote, upsertInstall } from "./skill-install";

const request = (patch: Partial<SkillInstallRequest> = {}): SkillInstallRequest => ({
  id: "a", workspaceId: "w1", chatSessionId: null, sourceUrl: "https://github.com/acme/app", commit: "c".repeat(40), status: "pending",
  name: "demo", description: "", preview: "", files: [{ path: "SKILL.md", bytes: 10 }], hasScripts: false, createdAt: "2026-01-01T00:00:00.000Z", ...patch
});
const projects = [{ id: "w1", name: "demo-project" }, { id: "w2", name: "other" }];

describe("skill installs", () => {
  it("says when a package has scripts", () => {
    expect(scriptsNote(request({ hasScripts: true }))).toBe("Contains scripts. Quiver never runs them; an agent may if you let it.");
    expect(scriptsNote(request())).toBeNull();
  });

  it("offers the project only when one is open", () => {
    expect(scopeChoices(null, projects, "w1").map((choice) => choice.value)).toEqual(["global"]);
    expect(scopeChoices("gone", projects, "w1").map((choice) => choice.value)).toEqual(["global"]);
    expect(scopeChoices("w1", projects, "w1").map((choice) => choice.label)).toEqual(["All projects", "This project"]);
    // A request keeps the project it was made in, which need not be the open one.
    expect(scopeChoices("w2", projects, "w1")[1]).toMatchObject({ value: "project", label: "Only other" });
  });

  it("tells you to commit after a project install", () => {
    expect(installedText({ name: "demo", scope: "project", needsCommit: true }))
      .toEqual({ title: "demo is installed for one project.", next: "Commit the skill's files before you start a new task." });
    expect(installedText({ name: "demo", scope: "global", needsCommit: false })).toEqual({ title: "demo is installed for all projects.", next: null });
  });

  it("never takes a settled request back to waiting", () => {
    const settled = [request({ status: "installed" })];
    expect(upsertInstall(settled, request())).toBe(settled);
    expect(upsertInstall([request()], request({ status: "dismissed" }))[0]!.status).toBe("dismissed");
    expect(mergePending(settled, [request()], ["a"])).toEqual(settled);
  });

  it("drops what no longer waits and keeps what arrived while it was asking", () => {
    const [old, fresh, listed] = [request({ id: "old" }), request({ id: "fresh" }), request({ id: "listed" })];
    expect(mergePending([old, fresh], [listed], ["old"]).map((r) => r.id)).toEqual(["fresh", "listed"]);
  });

  it("shows what waits, and what was installed here until it is closed", () => {
    const list = [request(), request({ id: "b", status: "installed" }), request({ id: "c", status: "dismissed" }), request({ id: "d", status: "installed" })];
    expect(openInstalls(list, { b: { name: "demo", scope: "global", needsCommit: false } }).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("names the files that cannot be shown", () => {
    expect(NOT_TEXT).toBe("This file is not text, so it cannot be shown.");
    expect(unreadableNote([])).toBeNull();
    expect(unreadableNote(["logo.png"])).toBe("You cannot read logo.png here, because it is not text.");
    expect(unreadableNote(["a.png", "b.bin"])).toBe("You cannot read a.png and b.bin here, because they are not text.");
  });

  it("knows when every file was read", () => {
    const files = [{ path: "SKILL.md", bytes: 1 }, { path: "a.png", bytes: 1 }, { path: "b.md", bytes: 1 }];
    const [text, notText, failure] = [{ text: "" }, { notText: true } as const, { failure: "Not connected" }];
    expect(filesRead(files, { "SKILL.md": text })).toBe("reading");
    expect(filesRead(files, { "SKILL.md": text, "a.png": notText })).toBe("reading");
    expect(filesRead(files, { "SKILL.md": text, "a.png": failure, "b.md": failure })).toBe("failed");
    expect(filesRead(files, { "SKILL.md": text, "a.png": notText, "b.md": text })).toBe("read");
  });

  it("says what to do when a picked skill has a name that is taken", () => {
    expect(importFailure("A skill named demo already exists.")).toBe("A skill named demo already exists. Delete that one first, or give this one another name.");
    expect(importFailure("SKILL.md has no frontmatter block")).toBe("SKILL.md has no frontmatter block");
  });

  it("says which skill a replacement deletes", () => {
    expect(existsText("demo", "global")).toBe("You already have a skill named demo for all projects. Replacing it deletes all its files.");
    expect(existsText("demo", "project")).toBe("The project already has a skill named demo. Replacing it deletes all its files.");
  });

  it("writes sizes short", () => {
    expect([0, 1, 999, 2048, 150_000].map(fileSize)).toEqual(["0 bytes", "1 byte", "999 bytes", "2 KB", "146 KB"]);
  });
});
