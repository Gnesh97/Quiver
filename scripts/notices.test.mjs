import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installedPackages, notices, packageDirs } from "./notices.mjs";

let root;
beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), "notices-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function pkg(dir, json, files = {}) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(json));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, dir, name), content);
  return path.join(root, dir);
}

it("finds every package of a deployed node_modules, but not our own", () => {
  const a = pkg("node_modules/a", { name: "a", version: "1.0.0" });
  const b = pkg("node_modules/a/node_modules/@s/b", { name: "@s/b", version: "2.0.0" });
  pkg("node_modules/@acp/shared", { name: "@acp/shared", version: "0.1.0" });
  expect(installedPackages(root).sort()).toEqual([a, b].sort());
});

it("maps bundled module ids to their package folders", () => {
  const react = pkg("node_modules/.pnpm/react@1/node_modules/react", { name: "react", version: "1.0.0" });
  const font = pkg("node_modules/@f/inter", { name: "@f/inter", version: "5.0.0" });
  const ids = [`\0${react}/index.js?commonjs-module`, `${react}/cjs/react.js`, `${font}/index.css`, path.join(root, "src/main.tsx"), "\0vite/preload-helper.js"];
  expect(packageDirs(ids).sort()).toEqual([font, react].sort());
});

it("counts Vite when the bundle holds code that Vite itself added", () => {
  const vite = path.join(root, "node_modules/vite");
  expect(packageDirs(["\0vite/modulepreload-polyfill.js"], vite)).toEqual([vite]);
  expect(packageDirs([path.join(root, "src/main.tsx")], vite)).toEqual([]);
});

it("prints each package once, with its license and notice files", () => {
  const a = pkg("x/a", { name: "a", version: "1.0.0", license: "MIT" }, { LICENSE: "Copyright A", "NOTICE.md": "Notice A", "index.js": "code" });
  const copy = pkg("y/a", { name: "a", version: "1.0.0", license: "MIT" }, { LICENSE: "Copyright A" });
  const text = notices([copy, a, a]);
  expect(text.match(/^a@1\.0\.0 \(MIT\)$/gm)).toHaveLength(1);
  expect(text).toContain("Copyright A");
  expect(text).not.toContain("code");
});

it("names the author of a package that ships no license file", () => {
  const b = pkg("b", { name: "b", version: "2.0.0", license: "ISC", author: { name: "Bea" }, repository: { url: "git+https://example.com/b.git" } });
  const text = notices([b]);
  expect(text).toContain("b@2.0.0 (ISC)");
  expect(text).toContain("Bea");
  expect(text).toContain("https://example.com/b.git");
});
