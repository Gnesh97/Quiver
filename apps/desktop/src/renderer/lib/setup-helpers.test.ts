import { AcpProjectConfigSchema } from "@acp/shared";
import { describe, expect, it, vi } from "vitest";
import {
  SETUP_DISMISSED_KEY, buildSetupFromDraft, dismissSetupId, draftFromSetup,
  formatCommand, formatCommands, loadDismissedSetupIds, parseCommandLine,
  parseCommandLines, parsePathLines, shouldOfferSetup, stackLabel
} from "./setup-helpers.js";

const jargon = /membership|worktree|dry[- ]run|\bsteer|daemon|\bdoom|evidence bundle|supersede|lead chat|direct run|cooldown/i;

function errorOf(result: { ok: true } | { ok: false; error: string }) {
  if (result.ok) throw new Error("Expected an error");
  expect(result.error).not.toMatch(jargon);
  return result.error;
}

describe("commands", () => {
  it("normalizes whitespace and round-trips commands with and without arguments", () => {
    const spec = { command: "pnpm", args: ["--filter", "@app/web", "test"], timeoutSec: 300 };
    expect(parseCommandLine("  pnpm\t--filter  @app/web test ")).toEqual({ ok: true, spec });
    expect(formatCommand(spec)).toBe("pnpm --filter @app/web test");
    expect(parseCommandLine(formatCommand(spec))).toEqual({ ok: true, spec });
    const specs = [spec, { command: "go", args: [], timeoutSec: 300 }];
    expect(formatCommands(specs)).toBe("pnpm --filter @app/web test\ngo");
    expect(parseCommandLines("\r\n pnpm --filter @app/web test\r\n  \n go\n")).toEqual({ ok: true, specs });
    expect(parseCommandLines(" \n")).toEqual({ ok: true, specs: [] });
  });

  it.each(['"two words"', "'quoted'", "&&", ";", "|", "*", "a;b"])("names the bad token in %s", (token) => {
    expect(errorOf(parseCommandLine("echo " + token))).toContain(token.split(" ")[0]);
  });

  it("rejects empty commands and stops at the first invalid line", () => {
    expect(errorOf(parseCommandLine(" \t "))).toMatch(/command/i);
    expect(errorOf(parseCommandLine("bad!"))).toContain("bad!");
    expect(errorOf(parseCommandLines("go\nnpm && test\n*"))).toContain("&&");
  });

  it("accepts exact limits and rejects each overflow", () => {
    const command = "a".repeat(200);
    const args = Array(64).fill("b".repeat(1000)).join(" ");
    expect(parseCommandLine(command + " " + args).ok).toBe(true);
    expect(errorOf(parseCommandLine(command + "a"))).toContain("200");
    expect(errorOf(parseCommandLine("go " + args + " x"))).toContain("64");
    expect(errorOf(parseCommandLine("go " + "b".repeat(1001)))).toContain("1000");
  });
});

describe("paths", () => {
  it("trims folder names and rejects paths outside the project", () => {
    expect(parsePathLines("  my folder \r\n \n vendor/lib ", true))
      .toEqual({ ok: true, paths: ["my folder", "vendor/lib"] });
    for (const path of ["../secret", "src\\..\\secret", "/root", "C:\\root", "a".repeat(501)]) {
      expect(errorOf(parsePathLines("src\n" + path, true))).toMatch(/folder/i);
    }
  });

  it("allows blocked patterns up to 200 characters", () => {
    const paths = ["*.p12", ".env.*", "secrets/**", "!.env.example", "../secret", "a".repeat(200)];
    expect(parsePathLines(" \n " + paths.join(" \r\n ") + "\n", false)).toEqual({ ok: true, paths });
    expect(errorOf(parsePathLines("a".repeat(201), false))).toContain("200");
  });
});

const base = AcpProjectConfigSchema.parse({
  version: 1,
  bootstrap: {
    link: ["vendor", "cache"],
    copy: ["config"],
    prepareCommands: [{ command: "pnpm", args: ["install"], timeoutSec: 300 }],
    cleanupCommands: [{ command: "clean", timeoutSec: 45 }]
  },
  env: { template: ".env.example", target: ".env.local", overrides: { PORT: "3000" }, denyPaths: ["*.p12", ".env.*"] },
  verify: {
    build: [{ command: "pnpm", args: ["build"], timeoutSec: 300 }],
    lint: [{ command: "lint", timeoutSec: 300 }],
    test: [{ command: "go", args: ["test"], timeoutSec: 300 }]
  }
});

it("labels every supported stack", () => {
  expect((["node", "python", "go", "rust"] as const).map(stackLabel))
    .toEqual(["Node.js", "Python", "Go", "Rust"]);
});

it("offers setup only for an unconfigured, undismissed workspace", () => {
  const proposal = { exists: false, stacks: [], setup: base };
  const input = { proposal, workspaceId: "a", dismissedIds: new Set(["b"]) };
  expect(shouldOfferSetup(input)).toBe(true);
  expect(shouldOfferSetup({ ...input, proposal: { ...proposal, exists: true } })).toBe(false);
  expect(shouldOfferSetup({ ...input, workspaceId: "b" })).toBe(false);
  expect(shouldOfferSetup({ ...input, workspaceId: "" })).toBe(false);
  expect(shouldOfferSetup({ ...input, proposal: null })).toBe(false);
});

describe("dismissed IDs", () => {
  it("stores a unique JSON array without changing the original set", () => {
    const ids = new Set(["a"]);
    const setItem = vi.fn();
    const next = dismissSetupId(ids, "b", { setItem });
    expect(ids).toEqual(new Set(["a"]));
    expect(next).toEqual(new Set(["a", "b"]));
    expect(SETUP_DISMISSED_KEY).toBe("quiver.setupDismissed");
    expect(setItem).toHaveBeenCalledWith(SETUP_DISMISSED_KEY, '["a","b"]');
    const getItem = vi.fn(() => '["a",1,"b","a"]');
    expect(loadDismissedSetupIds({ getItem })).toEqual(next);
    expect(getItem).toHaveBeenCalledWith(SETUP_DISMISSED_KEY);
  });

  it("recovers from missing, corrupt and non-array data", () => {
    for (const value of [null, "{", "{}", '"a"', "null"]) {
      expect(loadDismissedSetupIds({ getItem: () => value })).toEqual(new Set());
    }
  });

  it("keeps the in-memory result when storage fails or is absent", () => {
    const fail = () => { throw new Error("Storage unavailable"); };
    expect(loadDismissedSetupIds({ getItem: fail })).toEqual(new Set());
    expect(dismissSetupId(new Set(), "a", { setItem: fail })).toEqual(new Set(["a"]));
    expect(loadDismissedSetupIds()).toEqual(new Set());
    expect(dismissSetupId(new Set(), "a")).toEqual(new Set(["a"]));
  });

  it("handles a browser that blocks access to localStorage itself", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("Access denied"); }
    });
    try {
      expect(loadDismissedSetupIds()).toEqual(new Set());
      expect(dismissSetupId(new Set(), "a")).toEqual(new Set(["a"]));
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});

describe("setup drafts", () => {
  const draft = {
    link: "vendor\ncache", prepare: "pnpm install", build: "pnpm build",
    lint: "lint", test: "go test", denyPaths: "*.p12\n.env.*", approve: false
  };

  it("starts unapproved and preserves hidden settings when applying edits", () => {
    expect(draftFromSetup(base)).toEqual(draft);
    expect(buildSetupFromDraft(base, draft)).toEqual({ ok: true, input: { setup: base, approve: false } });
    const edited = { ...draft, approve: true, link: "", prepare: "", test: "pytest", denyPaths: "secrets/**" };
    expect(buildSetupFromDraft(base, edited)).toEqual({
      ok: true,
      input: {
        approve: true,
        setup: {
          ...base,
          bootstrap: { ...base.bootstrap, link: [], prepareCommands: [] },
          env: { ...base.env, denyPaths: ["secrets/**"] },
          verify: { ...base.verify, test: [{ command: "pytest", args: [], timeoutSec: 300 }] }
        }
      }
    });
  });

  it.each([
    ["link", 32], ["prepare", 10], ["build", 5], ["lint", 5], ["test", 5], ["denyPaths", 64]
  ] as const)("enforces the %s limit of %i entries", (field, limit) => {
    const lines = "item\n".repeat(limit);
    expect(buildSetupFromDraft(base, { ...draft, [field]: lines }).ok).toBe(true);
    const error = errorOf(buildSetupFromDraft(base, { ...draft, [field]: lines + "extra" }));
    expect(error).toContain(String(limit));
    expect(error).toMatch(/folder|prepare|build|lint|test|blocked/i);
  });

  it("reports invalid entries in each editable field", () => {
    expect(errorOf(buildSetupFromDraft(base, { ...draft, link: "../secret" }))).toMatch(/folder/i);
    expect(errorOf(buildSetupFromDraft(base, { ...draft, denyPaths: "x".repeat(201) }))).toContain("200");
    for (const field of ["prepare", "build", "lint", "test"]) {
      expect(errorOf(buildSetupFromDraft(base, { ...draft, [field]: "go | grep" }))).toContain("|");
    }
  });
});
