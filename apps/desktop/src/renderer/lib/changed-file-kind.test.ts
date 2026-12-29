import { describe, expect, it } from "vitest";
import {
  classifyChangedFile,
  isTestChangedFile,
  summarizeChangedFiles,
  type ChangedFileKind,
} from "./changed-file-kind";

describe("classifyChangedFile", () => {
  it.each<[string, ChangedFileKind]>([
    ["src/index.ts", "code"],
    ["src/Mockup.tsx", "code"],
    ["src/Latest.java", "code"],
    ["src/main/java/PodSpec.java", "code"],
    ["generators/rails/integration_test/template.rb", "code"],
    ["requirements/dev.txt", "code"],
    ["CMakeLists.txt", "code"],
    ["src/icon.meta", "code"],
    ["vendor/example.com/widget/main.ts", "code"],
    ["src\\generated\\index.ts", "code"],
    ["src/index.test.ts", "tests"],
    ["lib/__TESTS__/helpers.ts", "tests"],
    ["src/TestClock.tftest.hcl", "tests"],
    ["app/Shop.Api.IntegrationTests/Clock.cs", "tests"],
    ["src/androidTest/kotlin/Clock.kt", "tests"],
    ["ext/ut_clock/ClockTests.cpp", "tests"],
    ["integration-tests/clock.rb", "tests"],
    ["spec/clock_spec.rb", "tests"],
    ["src/__tests__/__fixtures__/input.json", "mocks"],
    ["src/__snapshots__/render.test.ts.snap", "mocks"],
    ["test/screens.spec.ts-snapshots/page.png", "mocks"],
    ["src/userTestFixtures.ts", "mocks"],
    ["src/MockClock.ts", "mocks"],
    ["tests/order.verified.md", "mocks"],
    ["tests/fixtures/db/schema.rb", "mocks"],
    ["tests/fixtures/PNPM-LOCK.YAML", "generated"],
    ["pkg/client.pb.go", "generated"],
    ["src/Generated/index.ts", "generated"],
    [".yarn/releases/yarn.cjs", "generated"],
    ["drizzle/meta/0012_snapshot.json", "generated"],
    ["vendor/example.com/widget/widget.go", "generated"],
    ["Assets/sprites/icon.png.meta", "generated"],
    ["README", "docs"],
    ["LICENSE-APACHE-2.0", "docs"],
    ["API_SPEC.md", "docs"],
    ["specs/requirements.md", "docs"],
    ["integration-tests/README.md", "docs"],
  ])("classifies %s as %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
    expect(isTestChangedFile(path)).toBe(kind === "tests" || kind === "mocks");
  });
});

describe("summarizeChangedFiles", () => {
  it("sums additions and deletions independently across all buckets", () => {
    expect(summarizeChangedFiles([
      { path: "src/index.ts", additions: 4, deletions: 2 },
      { path: "src/model.ts", additions: 1, deletions: 3 },
      { path: "src/index.test.ts", additions: 8, deletions: 1 },
      { path: "fixtures/data.json", additions: 0, deletions: 4 },
      { path: "pnpm-lock.yaml", additions: 100, deletions: 80 },
      { path: "README.md", additions: 3, deletions: 0 },
    ])).toEqual({
      code: { additions: 5, deletions: 5 },
      tests: { additions: 8, deletions: 1 },
      mocks: { additions: 0, deletions: 4 },
      generated: { additions: 100, deletions: 80 },
      docs: { additions: 3, deletions: 0 },
    });
  });

  it("returns fresh zero-valued buckets for an empty change list", () => {
    const summary = summarizeChangedFiles([]);
    const empty = { additions: 0, deletions: 0 };
    expect(summary).toEqual({ code: empty, tests: empty, mocks: empty, generated: empty, docs: empty });
    summary.code.additions = 10;
    expect(summary.tests.additions).toBe(0);
    expect(summarizeChangedFiles([]).code.additions).toBe(0);
  });
});
