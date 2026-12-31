import { describe, expect, it } from "vitest";
import {
  extractGithubEntityRefs,
  matchInlineCodeEntity,
  parseEntitySegments,
  remarkEntityChips,
  type EntityParseContext,
} from "./entity-chips";

const repo = "Owner/Project";
const base = "https://github.com/" + repo;

function entities(text: string, ctx: EntityParseContext = {}) {
  return parseEntitySegments(text, ctx).flatMap((part) => part.type === "entity" ? [part.entity] : []);
}

describe("entity references", () => {
  it("recognizes explicit references and preserves surrounding text", () => {
    const text = "pr #76, Pull Request #77, ISSUE #12, Release v0.7.5, release notes, CI run 52568486154, run #1234567, commit A1b2C3d.";
    expect(entities(text).map((chip) => chip.label)).toEqual([
      "PR #76", "PR #77", "Issue #12", "Release v0.7.5",
      "CI run 52568486154", "CI run 1234567", "Commit A1b2C3d",
    ]);
    expect(parseEntitySegments("See PR #76.", { defaultRepo: repo })).toEqual([
      { type: "text", value: "See " },
      { type: "entity", entity: { kind: "pr", number: 76, key: "owner/project:pr:76", label: "PR #76", url: null } },
      { type: "text", value: "." },
    ]);
  });

  it.each([
    ["pull/76", { kind: "pr", number: 76 }],
    ["issues/12", { kind: "issue", number: 12 }],
    ["releases/tag/v0.7.5", { kind: "release", tag: "v0.7.5" }],
    ["actions/runs/52568486154", { kind: "run", id: 52568486154 }],
    ["commit/a1b2c3d", { kind: "commit", sha: "a1b2c3d" }],
  ] as const)("recognizes %s URLs", (route, ref) => {
    const url = base + "/" + route;
    expect(entities("(" + url + ").")).toMatchObject([{ ...ref, repo, url }]);
    expect(extractGithubEntityRefs(url)).toEqual([{ ...ref, repo }]);
  });

  it.each(["PR #76–#80", "PR #76-#80", "PR #76–80"])("expands %s", (text) => {
    expect(entities(text).map((chip) => chip.label)).toEqual(["PR #76", "PR #77", "PR #78", "PR #79", "PR #80"]);
    expect(parseEntitySegments(text, {}).filter((part) => part.type === "text")).toHaveLength(4);
  });

  it("caps each range independently", () => {
    expect(entities("PR #1–#999 and PR #30-#50")).toHaveLength(20);
    expect(entities("PR #1–#999").at(-1)?.label).toBe("PR #10");
  });

  it("ignores bare numbers, colors, short runs and invalid hashes", () => {
    const text = "#123 #18181c run 2 tests CI run 123456 run #42 commit abcdef commit abcdefg PR #18181c";
    expect(parseEntitySegments(text, {})).toEqual([{ type: "text", value: text }]);
  });

  it("skips both fence styles and includes inline code", () => {
    const markdown = "PR #1\n~~~ts\nIssue #2\n~~~\n\x60\x60\x60js\nPR #3\n\x60\x60\x60\nSee \x60commit a1b2c3d\x60.\n~~~\nPR #4";
    expect(extractGithubEntityRefs(markdown)).toEqual([
      { kind: "pr", number: 1 }, { kind: "commit", sha: "a1b2c3d" },
    ]);
  });

  it("deduplicates by repository and stops at 15 unique references", () => {
    const markdown = "PR #1 " + base + "/pull/1 " + Array.from({ length: 20 }, (_, i) => "PR #" + (i + 1)).join(" ");
    const refs = extractGithubEntityRefs(markdown, repo);
    expect(refs).toHaveLength(15);
    expect(refs.at(-1)).toEqual({ kind: "pr", number: 15 });
  });

  it("respects fence length and quoted fences", () => {
    const markdown = "~~~~\n~~~\nPR #1\n~~~~\n> ~~~\n> Issue #2\n> ~~~\nPR #3";
    expect(extractGithubEntityRefs(markdown)).toEqual([{ kind: "pr", number: 3 }]);
  });
});

describe("file references", () => {
  it.each([
    ["C:\\Vault", "c:\\VAULT\\🏰 300-Projects\\app\\Proje-Durumu.md"],
    ["/home/vault", "/home/vault/🏰 300-Projects/app/Proje-Durumu.md"],
  ])("preserves spaces and emoji under %s", (vaultRoot, path) => {
    expect(entities("See " + path + ":7-10.", { vaultRoot })).toMatchObject([
      { kind: "file", path, isVault: true, line: 7, endLine: 10 },
    ]);
  });

  it("checks root boundaries and nested roots", () => {
    const ctx = { vaultRoot: "C:\\Vault", workspaceRoot: "C:\\", attachedFolders: ["D:\\Other"] };
    expect(entities("C:\\Vault-Evil\\a.md D:\\Other\\b.ts C:\\Vault\\c.md", ctx)
      .map((chip) => chip.kind === "file" && chip.isVault)).toEqual([false, false, true]);
    expect(entities("C:\\Vault-Evil\\a.md", { vaultRoot: ctx.vaultRoot })).toEqual([]);
  });

  it("keeps paths inside their roots and respects POSIX casing", () => {
    const ctx = { workspaceRoot: "/repo", vaultRoot: "/repo/Notes" };
    expect(entities("../outside/a.ts /repo/Notes/../a.md", ctx)).toEqual([]);
    expect(entities("Notes/a.md /repo/notes/b.md", ctx)).toMatchObject([
      { isVault: true }, { isVault: false },
    ]);
  });

  it.each([
    ["C:\\Repo", "apps/desktop/App.tsx:42:3", "C:\\Repo\\apps\\desktop\\App.tsx"],
    ["/repo", "packages\\core\\src\\github.ts:42:3", "/repo/packages/core/src/github.ts"],
  ])("resolves relative files under %s", (workspaceRoot, text, path) => {
    expect(entities(text, { workspaceRoot })).toMatchObject([{ path, line: 42, column: 3, isVault: false }]);
    expect(entities("https://example.org/a/b.ts App.tsx /elsewhere/a.ts", { workspaceRoot })).toEqual([]);
    expect(entities(text)).toEqual([]);
  });

  it("does not turn ordinary release prose into a release chip", () => {
    expect(entities("We plan to release 2026 features and release notes.")).toEqual([]);
    expect(entities("See Release v0.7.5 and release 1.2.3.").map((chip) => chip.label)).toEqual([
      "Release v0.7.5",
      "Release 1.2.3"
    ]);
  });

  it("converts autolinked GitHub entity links while preserving ordinary links", () => {
    const tree = {
      type: "root",
      children: [{
        type: "paragraph",
        children: [
          { type: "link", url: `${base}/pull/76`, children: [{ type: "text", value: `${base}/pull/76` }] },
          { type: "link", url: `${base}/pull/77`, children: [{ type: "text", value: "Custom label" }] }
        ]
      }]
    };
    remarkEntityChips({})(tree);
    expect(tree.children[0]!.children![0]!.type).toBe("quiverEntity");
    expect(tree.children[0]!.children![1]!.type).toBe("link");
  });

  it("decodes encoded release URLs and skips non-GitHub links or subpages", () => {
    const encoded = "https://github.com/demo/repo/releases/tag/storage%2Fv1.50.0";
    expect(extractGithubEntityRefs(encoded)).toEqual([{ kind: "release", tag: "storage/v1.50.0", repo: "demo/repo" }]);
    const tree = {
      type: "root",
      children: [{
        type: "paragraph",
        children: [
          { type: "link", url: encoded, children: [{ type: "text", value: encoded }] },
          { type: "link", url: "https://tracker.example/team/project/issues/12", children: [{ type: "text", value: "https://tracker.example/team/project/issues/12" }] },
          { type: "link", url: `${base}/pull/76/files`, children: [{ type: "text", value: `${base}/pull/76/files` }] }
        ]
      }]
    };
    remarkEntityChips({})(tree);
    expect(tree.children[0]!.children![0]!.type).toBe("quiverEntity");
    expect(tree.children[0]!.children![1]!.type).toBe("link");
    expect(tree.children[0]!.children![2]!.type).toBe("link");
  });

  it("skips schema-invalid Unicode release tags from lookup without blocking valid refs or rendering", () => {
    const unicodeUrl = "https://github.com/demo/repo/releases/tag/caf%C3%A9";
    expect(extractGithubEntityRefs(`${unicodeUrl} and PR #42`)).toEqual([
      { kind: "pr", number: 42 }
    ]);
    expect(parseEntitySegments(unicodeUrl, {})).toEqual([
      {
        type: "entity",
        entity: {
          kind: "release",
          tag: "café",
          repo: "demo/repo",
          key: "demo/repo:release:café",
          url: unicodeUrl,
          label: "Release café"
        }
      }
    ]);
  });

  it("matches Windows roots written with forward slashes", () => {
    const ctx = { workspaceRoot: String.raw`C:\Repo`, vaultRoot: String.raw`C:\Vault` };
    expect(entities("C:/Repo/src/app.ts:12 C:/Vault/Notes/Plan.md", ctx)).toMatchObject([
      { kind: "file", isVault: false, line: 12 },
      { kind: "file", isVault: true }
    ]);
  });

  it("handles file hash line anchors", () => {
    expect(matchInlineCodeEntity("src/app.ts#L18-L24", { workspaceRoot: "/repo" })).toMatchObject({
      kind: "file",
      path: "/repo/src/app.ts",
      line: 18,
      endLine: 24
    });
  });

  it("requires a single whole inline match", () => {
    expect(matchInlineCodeEntity("  PR #76  ", {})).toMatchObject({ kind: "pr", number: 76 });
    expect(matchInlineCodeEntity(" src/main.ts:4 ", { workspaceRoot: "/repo" })).toMatchObject({ line: 4 });
    for (const code of ["see PR #1", "PR #1 and PR #2", "PR #1-#2", "src/a.ts extra"]) {
      expect(matchInlineCodeEntity(code, { workspaceRoot: "/repo" })).toBeNull();
    }
  });
});

it("transforms attachment references in prose and inline code into file chips", () => {
  const ref = "@attachment:0123456789/a.png";
  const paragraph = { type: "paragraph", children: [
    { type: "text", value: `See (${ref}), then ` },
    { type: "inlineCode", value: ref },
  ] };
  remarkEntityChips({})(paragraph);
  const file = { kind: "file", path: "a.png", isVault: false, label: "a.png" };
  const chip = { type: "quiverEntity", data: { hName: "quiver-entity", hProperties: { "data-entity": JSON.stringify(file) } } };
  expect(paragraph.children).toEqual([
    { type: "text", value: "See (" }, chip, { type: "text", value: "), then " }, chip,
  ]);
});

it("transforms nested text and inline code while preserving excluded nodes", () => {
  const skipped = ["code", "link", "linkReference", "definition", "quiverEntity"].map((type) => ({
    type, value: "PR #1", children: [{ type: "text", value: "Issue #2" }],
  }));
  const paragraph = { type: "paragraph", children: [
    { type: "text", value: "See PR #1" }, { type: "inlineCode", value: "Issue #2" },
    { type: "inlineCode", value: "see PR #3" },
  ] };
  const tree = { type: "root", children: [paragraph, ...skipped] };
  const original = structuredClone(skipped);
  const transform = remarkEntityChips({});
  transform(tree);
  transform(tree);
  expect(tree.children.slice(1)).toEqual(original);
  expect(paragraph.children).toEqual([
    { type: "text", value: "See " },
    ...entities("PR #1 Issue #2").map((entity) => ({
      type: "quiverEntity", data: { hName: "quiver-entity", hProperties: { "data-entity": JSON.stringify(entity) } },
    })),
    { type: "inlineCode", value: "see PR #3" },
  ]);
});
