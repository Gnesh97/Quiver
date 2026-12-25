import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RoutingFileSchema, type RoutingSignals } from "@acp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { classifyEscalation, computeRoutingSignals, routeTask2D } from "./router-2d.js";
import { RoutingConfigLoader } from "./routing-config.js";

const config = RoutingFileSchema.parse({
  version: 1,
  tierModels: {
    "codex-cli": { fast: "gpt-6-luna", balanced: "gpt-6.2-sol", frontier: "gpt-6.3-astra" },
    "claude-code": { fast: "claude-sonnet-5-6", balanced: "claude-sonnet-5-6", frontier: "claude-opus-5-6" },
    "antigravity-cli": { fast: null, balanced: null, frontier: null }
  },
  matrix: [
    { maxScore: 3, tier: "fast", effort: "low" },
    { maxScore: 6, tier: "balanced", effort: "medium" },
    { maxScore: 8, tier: "balanced", effort: "high" },
    { maxScore: 10, tier: "frontier", effort: "high" }
  ]
});

const simpleInput = {
  prompt: "Fix the return value in src/main.ts",
  hasOracle: true,
  matchedFileCount: 1,
  estimatedTokens: 1000,
  profile: "quick_fix"
} as const;

describe("computeRoutingSignals", () => {
  it("scores a specific, small task with an oracle at zero", () => {
    const signals = computeRoutingSignals(simpleInput);
    expect(signals).toMatchObject({
      oracleStrength: 0, impactRadius: 0, dependencyDepth: 0, ambiguity: 0, contextSize: 0
    });
    expect(signals.reasons).toHaveLength(5);
    expect(signals.reasons.every((reason) => reason.length > 0)).toBe(true);
    expect(routeTask2D({ config, adapterId: "codex-cli", signals })).toMatchObject({
      score: 0, tier: "fast", effort: "low", model: "gpt-6-luna"
    });
  });

  it("scores a vague deep-debug task without an oracle at ten", () => {
    const signals = computeRoutingSignals({
      prompt: "Improve everything across the entire application",
      hasOracle: false,
      matchedFileCount: 12,
      estimatedTokens: 9000,
      profile: "deep_debug"
    });
    expect(signals).toMatchObject({
      oracleStrength: 2, impactRadius: 2, dependencyDepth: 2, ambiguity: 2, contextSize: 2
    });
    expect(routeTask2D({ config, adapterId: "codex-cli", signals })).toMatchObject({
      score: 10, tier: "frontier", effort: "high", model: "gpt-6.3-astra"
    });
  });

  it.each([[true, 0], [false, 2]])("scores oracle availability %s as %i", (hasOracle, expected) => {
    expect(computeRoutingSignals({ ...simpleInput, hasOracle }).oracleStrength).toBe(expected);
  });

  it.each([[0, 0], [2, 0], [3, 1], [6, 1], [7, 2]])("scores %i matched files as %i", (matchedFileCount, expected) => {
    expect(computeRoutingSignals({ ...simpleInput, matchedFileCount }).impactRadius).toBe(expected);
  });

  it.each([[0, 0], [2500, 0], [2501, 1], [6000, 1], [6001, 2]])("scores %i tokens as %i", (estimatedTokens, expected) => {
    expect(computeRoutingSignals({ ...simpleInput, estimatedTokens }).contextSize).toBe(expected);
  });

  it.each([
    ["quick_fix", 0], ["cross_review", 0], ["spec_feature", 1], ["deep_debug", 2]
  ] as const)("scores the %s profile as %i", (profile, expected) => {
    expect(computeRoutingSignals({ ...simpleInput, profile }).dependencyDepth).toBe(expected);
  });

  it.each(["migration", "REFACTOR", "architecture", "concurrency", "schema"])("scores %s as deep dependency work", (keyword) => {
    expect(computeRoutingSignals({ ...simpleInput, prompt: `Handle ${keyword} in src/main.ts` }).dependencyDepth).toBe(2);
  });

  it.each(["multi-file", "multi-module", "across", "integration", "contract"])("scores %s as cross-file work", (keyword) => {
    expect(computeRoutingSignals({ ...simpleInput, prompt: `Handle ${keyword} in src/main.ts` }).dependencyDepth).toBe(1);
  });

  it("prioritizes deep dependencies over cross-file signals", () => {
    expect(computeRoutingSignals({ ...simpleInput, profile: "spec_feature", prompt: "Schema migration across modules" }).dependencyDepth).toBe(2);
  });

  it.each([
    ["Update src/main.ts now", 0],
    ["Update main.ts now please", 0],
    ["Fix src\\router\\main.ts today", 0],
    ["Fix the logic in `run`", 0],
    ["Fix the logic in runTask", 0],
    ["Adjust the TaskRunner implementation", 0],
    ["Update the task_runner implementation", 0],
    ["Update run() to handle errors", 0],
    ["Fix src/main.ts now!", 0],
    ["Fix src/main.ts now", 1],
    ["Fix main.ts", 1],
    ["Fix it", 2],
    ["a".repeat(24), 2],
    ["a".repeat(25), 1],
    ["Improve everything across the project", 2],
    ["Please update this to work better", 2],
    ["Please fix the code for me today", 2],
    ["Improve the output in src/main.ts", 0],
    ["Return an error when a session expires", 1]
  ] as const)("scores ambiguity for %j as %i", (prompt, expected) => {
    expect(computeRoutingSignals({ ...simpleInput, prompt }).ambiguity).toBe(expected);
  });
});

function signalsForScore(score: number): RoutingSignals {
  return {
    oracleStrength: Math.min(2, score),
    impactRadius: Math.min(2, Math.max(0, score - 2)),
    dependencyDepth: Math.min(2, Math.max(0, score - 4)),
    ambiguity: Math.min(2, Math.max(0, score - 6)),
    contextSize: Math.min(2, Math.max(0, score - 8)),
    reasons: ["Signal explanation"]
  };
}

describe("routeTask2D", () => {
  it.each([
    [0, "fast", "low"], [3, "fast", "low"],
    [4, "balanced", "medium"], [6, "balanced", "medium"],
    [7, "balanced", "high"], [8, "balanced", "high"],
    [9, "frontier", "high"], [10, "frontier", "high"]
  ] as const)("maps score %i to %s/%s for all adapters", (score, tier, effort) => {
    const signals = signalsForScore(score);
    for (const [adapterId, models] of Object.entries(config.tierModels)) {
      const decision = routeTask2D({ config, adapterId, signals });
      expect(decision).toMatchObject({ score, tier, effort, model: models[tier], overridden: false, signals });
      expect(decision.rationale).toContain("Signal explanation");
    }
  });

  it("uses the last matrix entry when no threshold matches", () => {
    const partialMatrix = { ...config, matrix: config.matrix.slice(0, 2) };
    expect(routeTask2D({ config: partialMatrix, adapterId: "codex-cli", signals: signalsForScore(10) })).toMatchObject({
      score: 10, tier: "balanced", effort: "medium", model: "gpt-6.2-sol"
    });
  });

  it("uses the first matching matrix entry in configuration order", () => {
    const unsorted = { ...config, matrix: [...config.matrix].reverse() };
    expect(routeTask2D({ config: unsorted, adapterId: "codex-cli", signals: signalsForScore(0) })).toMatchObject({
      tier: "frontier", effort: "high"
    });
  });

  it("returns a null model for an unconfigured adapter", () => {
    expect(routeTask2D({ config, adapterId: "unknown", signals: signalsForScore(5) }).model).toBeNull();
  });

  it.each([
    [{ tier: "frontier" }, { tier: "frontier", effort: "low", model: "gpt-6.3-astra" }],
    [{ effort: "xhigh" }, { tier: "fast", effort: "xhigh", model: "gpt-6-luna" }],
    [{ model: "custom-model" }, { tier: "fast", effort: "low", model: "custom-model" }],
    [{ tier: "frontier", effort: "xhigh" }, { tier: "frontier", effort: "xhigh", model: "gpt-6.3-astra" }],
    [{ tier: "frontier", effort: "max", model: "custom-model" }, { tier: "frontier", effort: "max", model: "custom-model" }]
  ] as const)("applies override %j", (override, expected) => {
    const decision = routeTask2D({ config, adapterId: "codex-cli", signals: signalsForScore(0), override });
    expect(decision).toMatchObject({ ...expected, score: 0, overridden: true });
    expect(decision.rationale.some((reason) => /override/i.test(reason))).toBe(true);
  });

  it("allows explicit models for adapters with null tier models", () => {
    expect(routeTask2D({ config, adapterId: "antigravity-cli", signals: signalsForScore(0), override: { model: "custom" } })).toMatchObject({
      model: "custom", overridden: true
    });
  });

  it("does not flag an empty override", () => {
    expect(routeTask2D({ config, adapterId: "codex-cli", signals: signalsForScore(0), override: {} }).overridden).toBe(false);
  });
});

describe("classifyEscalation", () => {
  it.each([
    "context length exceeded", "CONTEXT WINDOW EXCEEDED", "context_length_exceeded",
    "token limit reached", "missing file", "Missing required source file", "ENOENT: no such file or directory",
    "Cannot find module './main'", "Unknown import", "undefined path", "Path is undefined",
    "File not found", "Module not found"
  ])("classifies %j as context_error", (message) => {
    expect(classifyEscalation(message)).toBe("context_error");
  });

  it.each(["AssertionError: expected 2 to equal 3", "Tests failed", "TypeError: undefined is not a function", "", "Unknown error"])("classifies %j as logic_error", (message) => {
    expect(classifyEscalation(message)).toBe("logic_error");
  });
});

describe("RoutingConfigLoader", () => {
  const tempDirs: string[] = [];
  const loaders: RoutingConfigLoader[] = [];

  function createFile(contents = stringify(config)): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-routing-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "routing.yaml");
    fs.writeFileSync(filePath, contents, "utf8");
    return filePath;
  }

  function createLoader(filePath: string): RoutingConfigLoader {
    const loader = new RoutingConfigLoader(filePath);
    loaders.push(loader);
    return loader;
  }

  afterEach(() => {
    for (const loader of loaders.splice(0)) loader.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("loads and validates YAML on construction", () => {
    expect(createLoader(createFile()).getConfig()).toEqual(config);
  });

  it.each(["version: [", "version: 2", stringify({ ...config, matrix: [] })])("rejects invalid initial YAML or schema", (contents) => {
    expect(() => createLoader(createFile(contents))).toThrow();
  });

  it("reloads valid edits and retains the last known-good config on read, YAML and schema errors", () => {
    const filePath = createFile();
    const loader = createLoader(filePath);
    const updated = { ...config, contextTokenBudget: 9000 };
    fs.writeFileSync(filePath, stringify(updated), "utf8");
    expect(loader.reload()).toBe(true);
    expect(loader.getConfig()).toEqual(updated);

    for (const invalid of ["version: [", stringify({ ...updated, contextTokenBudget: 0 })]) {
      fs.writeFileSync(filePath, invalid, "utf8");
      expect(loader.reload()).toBe(false);
      expect(loader.getConfig()).toEqual(updated);
    }
    fs.unlinkSync(filePath);
    expect(loader.reload()).toBe(false);
    expect(loader.getConfig()).toEqual(updated);
  });

  it("hot-reloads valid edits and preserves the last known-good config across invalid edits and file replacement", async () => {
    const filePath = createFile();
    const loader = createLoader(filePath);
    const onReload = vi.fn();
    loader.startWatching(onReload);

    const updated = { ...config, contextTokenBudget: 9000 };
    // Written again until seen: macOS can drop a change made right after the watch starts. The pause between writes
    // is longer than the loader's 150 ms debounce, which each write restarts.
    await vi.waitFor(async () => {
      fs.writeFileSync(filePath, stringify(updated), "utf8");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(onReload).toHaveBeenLastCalledWith(updated);
    }, { timeout: 10_000 });

    const callCount = onReload.mock.calls.length;
    for (const invalid of ["version: [", stringify({ ...updated, matrix: [] })]) {
      fs.writeFileSync(filePath, invalid, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(loader.getConfig()).toEqual(updated);
      expect(onReload).toHaveBeenCalledTimes(callCount);
    }

    const replaced = { ...config, contextTokenBudget: 4500 };
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, stringify(replaced), "utf8");
    fs.renameSync(tempPath, filePath);
    await vi.waitFor(() => expect(onReload).toHaveBeenLastCalledWith(replaced), { timeout: 3000 });
    expect(loader.getConfig()).toEqual(replaced);

    loader.close();
    fs.writeFileSync(filePath, stringify(config), "utf8");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(loader.getConfig()).toEqual(replaced);
  });
});
