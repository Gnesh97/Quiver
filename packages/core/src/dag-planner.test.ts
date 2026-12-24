import { describe, expect, it } from "vitest";
import { SpecTaskSchema } from "@acp/shared";
import { planDag } from "./dag-planner.js";

const t = (key: string, files: string[], dependsOn: string[] = []) =>
  SpecTaskSchema.parse({ key, title: key, prompt: key, files, dependsOn });

describe("planDag", () => {
  it("keeps disjoint tasks parallel and serializes overlapping ones", () => {
    const plan = planDag([t("a", ["src/api"]), t("b", ["src/ui/x.ts"]), t("c", ["SRC\\api\\routes.ts"])]);
    expect(plan.nodes.map((n) => n.dependsOn)).toEqual([[], [], ["a"]]);
    expect(plan.nodes[2]!.serializedAfter).toEqual(["a"]);
  });

  it("adds no edge when an explicit dependency already orders the pair", () => {
    const plan = planDag([t("a", ["x"], ["b"]), t("b", ["x"])]);
    expect(plan.nodes[1]!.dependsOn).toEqual([]);
  });

  it("treats empty lists and the repo root as overlapping everything, but not name prefixes", () => {
    const deps = (a: string[], b: string[]) => planDag([t("a", a), t("b", b)]).nodes[1]!.dependsOn;
    expect(deps([], ["x"])).toEqual(["a"]);
    expect(deps(["x"], [])).toEqual(["a"]);
    expect(deps(["."], ["x"])).toEqual(["a"]);
    expect(deps(["./src/api/"], ["src/api"])).toEqual(["a"]);
    expect(deps(["src/api"], ["src/api-v2"])).toEqual([]);
  });

  it("adds no edge when other tasks already order an overlapping pair", () => {
    const plan = planDag([t("a", ["x"]), t("b", ["y"], ["a"]), t("c", ["x"], ["b"])]);
    expect(plan.nodes.map((n) => [n.dependsOn, n.serializedAfter])).toEqual([[[], []], [["a"], []], [["b"], []]]);
  });

  it("treats a glob as the directory above its first wildcard", () => {
    const deps = (a: string, b: string) => planDag([t("a", [a]), t("b", [b])]).nodes[1]!.dependsOn;
    expect(deps("src/*.ts", "src/a.ts")).toEqual(["a"]);
    expect(deps("src/api/**/*.ts", "src/api/v1/x.ts")).toEqual(["a"]);
    expect(deps("**/*.ts", "docs/readme.md")).toEqual(["a"]);
    expect(deps("src/{a,b}.ts", "src/a.ts")).toEqual(["a"]);
    expect(deps("src/api/*.ts", "src/ui/x.ts")).toEqual([]);
    expect(deps("app/[id]/page.tsx", "app/[slug]/page.tsx")).toEqual([]);
  });

  it("rejects cycles, self-dependencies, unknown and duplicate keys", () => {
    expect(() => planDag([t("a", ["x"], ["b"]), t("b", ["y"], ["a"])])).toThrow(/cycle/i);
    expect(() => planDag([t("a", ["x"], ["a"])])).toThrow(/itself/i);
    expect(() => planDag([t("a", ["x"], ["zz"])])).toThrow(/unknown/i);
    expect(() => planDag([t("a", ["x"]), t("a", ["y"])])).toThrow(/duplicate/i);
  });
});
