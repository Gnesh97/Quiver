import { fileURLToPath } from "node:url";
import { ProvidersConfigLoader } from "@acp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, probeCliVersion } from "./error-classifier.js";

const execFile = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile
}));

describe("probeCliVersion", () => {
  it("forwards the supplied environment to execFile", async () => {
    const env = { ACP_TEST_PROBE_VAR: "account" };
    execFile.mockImplementationOnce((_command, _args, _options, done) => done(null, "1.0.0"));
    await probeCliVersion(process.execPath, undefined, env);
    expect(execFile).toHaveBeenCalledWith(process.execPath, ["--version"], {
      shell: false,
      windowsHide: true,
      timeout: 20_000,
      env
    }, expect.any(Function));
  });
});

const rules = new ProvidersConfigLoader(fileURLToPath(new URL("../../../config/providers.yaml", import.meta.url))).getConfig().errorRules;
// What Codex really printed when a Plus account ran out, after the line it always writes to stderr.
const codex = "Reading additional input from stdin. Close stdin to start the turn.\n" +
  "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit " +
  "https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2026 1:06 AM.";

describe("classifyError with the shipped rules", () => {
  afterEach(() => vi.useRealTimers());

  it("treats the Codex usage limit as a rate limit that lasts until the time it names", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 27, 0, 6) });
    const classified = classifyError(codex, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(3600);
  });

  // An upgraded install keeps the providers.yaml it was first given, which only knows the older phrases.
  it("recognises the Codex limit with a provider file written before the message was known", () => {
    expect(classifyError(codex, { ...rules, rate_limit: ["usage limit reached"] }).errorClass).toBe("rate_limit");
  });

  it("starts the summary at the line that matched, not at the noise before it", () => {
    expect(classifyError(codex, rules).summary.startsWith("You’ve hit your usage limit.")).toBe(true);
  });
});
