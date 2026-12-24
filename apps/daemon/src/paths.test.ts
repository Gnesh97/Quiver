import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConfigDir, seedConfig } from "./paths.js";

const names = ["providers.yaml", "routing.yaml", "skills.yaml"];

describe("config paths", () => {
  let root: string;
  let defaults: string;
  let cfg: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-paths-"));
    defaults = path.join(root, "defaults");
    cfg = path.join(root, "user", "config");
    fs.mkdirSync(defaults);
    for (const name of names) fs.writeFileSync(path.join(defaults, name), `default ${name}`);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("uses ACP_CONFIG_DIR when set, else the defaults", () => {
    expect(resolveConfigDir({ ACP_CONFIG_DIR: cfg }, defaults)).toBe(cfg);
    expect(resolveConfigDir({}, defaults)).toBe(defaults);
  });

  it("seeds missing files and never overwrites user edits", () => {
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "routing.yaml"), "edited");
    seedConfig(cfg, defaults);
    expect(fs.readFileSync(path.join(cfg, "routing.yaml"), "utf8")).toBe("edited");
    expect(fs.readFileSync(path.join(cfg, "providers.yaml"), "utf8")).toBe("default providers.yaml");
    expect(fs.readFileSync(path.join(cfg, "skills.yaml"), "utf8")).toBe("default skills.yaml");
  });

  it("creates the config directory on first run", () => {
    seedConfig(cfg, defaults);
    expect(fs.readdirSync(cfg).sort()).toEqual(names);
  });

  it("leaves the defaults directory alone when it is the config directory", () => {
    fs.rmSync(path.join(defaults, "skills.yaml"));
    seedConfig(defaults, defaults);
    expect(fs.existsSync(path.join(defaults, "skills.yaml"))).toBe(false);
  });
});
