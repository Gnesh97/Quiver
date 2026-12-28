import { expect, test } from "vitest";
import { select } from "./verify-fast.mjs";

test("desktop alone and shared with its direct dependents", () => {
  expect(select(["apps/desktop/src/App.tsx"])).toEqual(["apps/desktop"]);
  expect(select(["packages/shared/src/schemas.ts"])).toEqual(expect.arrayContaining([
    "packages/shared", "apps/daemon", "apps/desktop", "packages/core", "packages/adapters"
  ]));
  expect(select(["packages/core/src/example.ts"])).not.toContain("packages/shared");
});

test("skip documentation, pin the project config and cover scripts", () => {
  expect(select(["README.md", "docs/example.png"])).toEqual([]);
  expect(select([".acp.yaml"])).toEqual(["packages/core/src/repo-acp-config.test.ts"]);
  expect(select(["scripts/verify-fast.mjs"])).toEqual(["scripts"]);
});

test("missing base, config and unmapped paths require full verification", () => {
  for (const files of [null, ["package.json"], ["tsconfig.json"], ["vitest.config.ts"], ["apps/missing/a.ts"], ["unknown"]]) {
    expect(select(files)).toBeNull();
  }
});
