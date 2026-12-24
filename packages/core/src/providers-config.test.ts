import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProvidersConfigLoader } from "./providers-config.js";
import { RoutingConfigLoader } from "./routing-config.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const validYaml = (label: string) => `
version: 1
defaultCooldownSec: 120
maxHandoffs: 2
memberships:
  - id: codex-primary
    adapter: codex-cli
    label: ${label}
    binary: codex
    priority: 1
    concurrencyLimit: 2
    windowLimit: 50
    windowDurationSec: 18000
    enabled: true
errorRules:
  rate_limit: ["429"]
  auth: ["401"]
  transient: ["503"]
`;

describe("ProvidersConfigLoader", () => {
  it("names the broken file, for providers.yaml and routing.yaml", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-prov-cfg-"));
    tmpDirs.push(dir);
    const filePath = path.join(dir, "broken.yaml");
    fs.writeFileSync(filePath, "bad: [", "utf8");
    expect(() => new ProvidersConfigLoader(filePath)).toThrow(filePath);
    expect(() => new RoutingConfigLoader(filePath)).toThrow(filePath);
  });

  it("loads YAML, hot-reloads valid edits, and preserves last known-good config on invalid edits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-prov-cfg-"));
    tmpDirs.push(dir);
    const filePath = path.join(dir, "providers.yaml");
    fs.writeFileSync(filePath, validYaml("First Label"), "utf8");

    const loader = new ProvidersConfigLoader(filePath);
    expect(loader.getMembership("codex-primary")?.label).toBe("First Label");

    let reloadedLabel = "";
    loader.startWatching((cfg) => {
      reloadedLabel = cfg.memberships[0]?.label ?? "";
    });

    // Written again until seen: macOS can drop a change made right after the watch starts. The pause between writes
    // is longer than the loader's 150 ms debounce, which each write restarts.
    await vi.waitFor(async () => {
      fs.writeFileSync(filePath, validYaml("Updated Label"), "utf8");
      await new Promise((r) => setTimeout(r, 400));
      expect(reloadedLabel).toBe("Updated Label");
    }, { timeout: 10_000 });
    expect(loader.getMembership("codex-primary")?.label).toBe("Updated Label");

    // Malformed YAML must not clobber last known-good config
    fs.writeFileSync(filePath, "version: 99\nbad: [", "utf8");
    await new Promise((r) => setTimeout(r, 250));
    expect(loader.getMembership("codex-primary")?.label).toBe("Updated Label");
    loader.close();
  });
});
