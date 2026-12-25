import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoutingSuggestion } from "@acp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRoutingSuggestion } from "./routing-write.js";

const source = `# my routing
version: 1
tierModels: {}
matrix:
  - maxScore: 3 # small jobs
    tier: fast
    effort: low
  # the rest
  - maxScore: 10
    tier: balanced # cheap enough
    effort: medium
`;
const suggestion: RoutingSuggestion = {
  maxScore: 10, from: { tier: "balanced", effort: "medium" }, to: { tier: "balanced", effort: "high" },
  samples: 8, firstPassRate: 0.5, unitsPerPass: null, reason: "r"
};

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function file(content = source): string {
  dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), "acp-routing-")));
  const filePath = path.join(dirs.at(-1)!, "routing.yaml");
  fs.writeFileSync(filePath, content);
  return filePath;
}
const read = (filePath: string) => fs.readFileSync(filePath, "utf8");
const names = (filePath: string) => fs.readdirSync(path.dirname(filePath)).sort();
const refusal = () => Object.assign(new Error("locked"), { code: "EPERM" });

describe("applyRoutingSuggestion", () => {
  it("changes one row and keeps the comments", async () => {
    const filePath = file();
    await applyRoutingSuggestion(filePath, suggestion);
    expect(read(filePath)).toBe(source.replace("effort: medium", "effort: high"));
    expect(read(`${filePath}.bak`)).toBe(source);
    expect(names(filePath)).toEqual(["routing.yaml", "routing.yaml.bak"]);
  });

  it("keeps Windows line endings", async () => {
    const filePath = file(source.replaceAll("\n", "\r\n"));
    await applyRoutingSuggestion(filePath, suggestion);
    expect(read(filePath)).toBe(source.replace("effort: medium", "effort: high").replaceAll("\n", "\r\n"));
  });

  it("refuses a row that changed meanwhile", async () => {
    const changed = source.replace("effort: medium", "effort: xhigh");
    const filePath = file(changed);
    await expect(applyRoutingSuggestion(filePath, suggestion)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(read(filePath)).toBe(changed);
    expect(names(filePath)).toEqual(["routing.yaml"]);
  });

  it("leaves a damaged file untouched", async () => {
    for (const damaged of ["matrix: [oops", source.replace("version: 1", "version: 7")]) {
      const filePath = file(damaged);
      await expect(applyRoutingSuggestion(filePath, suggestion)).rejects.toThrow();
      expect(read(filePath)).toBe(damaged);
      expect(names(filePath)).toEqual(["routing.yaml"]);
    }
  });

  it("retries a rename that Windows refuses", async () => {
    const filePath = file();
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(refusal()).mockRejectedValueOnce(refusal());
    await applyRoutingSuggestion(filePath, suggestion);
    expect(rename).toHaveBeenCalledTimes(3);
    expect(read(filePath)).toContain("effort: high");

    const locked = file();
    rename.mockClear().mockRejectedValue(refusal());
    await expect(applyRoutingSuggestion(locked, suggestion)).rejects.toThrow("locked");
    expect(rename).toHaveBeenCalledTimes(5);
    expect(read(locked)).toBe(source);
    expect(names(locked)).toEqual(["routing.yaml", "routing.yaml.bak"]);
  });
});
