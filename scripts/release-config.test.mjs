// What an installed app needs from a release to update itself.
import fs from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const builder = read("electron-builder.yml");

describe("release configuration", () => {
  it("publishes to this repository", () => {
    expect(builder).toMatch(/^publish:\n {2}provider: github\n {2}owner: Gnesh97\n {2}repo: Quiver$/m);
  });

  it("names release files without spaces, which GitHub would rewrite", () => {
    expect(builder).toMatch(/^productName: Quiver$/m);
    expect(builder).toMatch(/^ {2}artifactName: \$\{productName\}-Setup-\$\{version\}\.\$\{ext\}$/m);
  });

  // An update keeps the name of an AppImage without a version in it, so shortcuts to it stay good.
  it("leaves the version out of the AppImage name", () => {
    expect(builder).toMatch(/^linux:\n {2}target: AppImage\n {2}artifactName: \$\{productName\}\.\$\{ext\}$/m);
  });

  it("uploads the update files to the draft release, and nothing publishes by itself", () => {
    const release = read(".github/workflows/release.yml");
    for (const pattern of ["build/release/latest*.yml", "build/release/*.blockmap"]) expect(release).toContain(`            ${pattern}\n`);
    expect(release).toContain("electron-builder --publish never");
    expect(JSON.parse(read("package.json")).scripts.dist).toContain("electron-builder --publish never");
  });

  it("keeps the packaged app of CI away from the real releases", () => {
    expect(read("scripts/smoke-appimage.sh")).toMatch(/^export ACP_UPDATE_FEED_URL=http:\/\/127\.0\.0\.1:\d+$/m);
  });

  it("ships the updater with the app", () => {
    expect(JSON.parse(read("apps/desktop/package.json")).dependencies).toHaveProperty("electron-updater");
  });
});
