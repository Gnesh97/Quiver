import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import {
  AcpProjectConfigSchema,
  DEFAULT_DENY_PATHS,
  isNpmNoTestStub,
  type AcpCommandSpec,
  type AcpProjectConfig,
  type SetupProposal,
  type SetupStack
} from "@acp/shared";

const MAX_FILE_BYTES = 1_048_576;

function repository(root: string) {
  function safePath(
    name: string,
    kind: "file" | "directory",
    { requireSizeLimit = false, forbidLeafSymlink = false } = {}
  ): string | undefined {
    const entry = path.join(root, name);
    try {
      const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
      if (!stat || (forbidLeafSymlink && stat.isSymbolicLink())) return;
      const resolved = fs.realpathSync(entry);
      const relative = path.relative(root, resolved);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
      const target = stat.isSymbolicLink() ? fs.statSync(resolved) : stat;
      if (kind === "directory") return target.isDirectory() ? resolved : undefined;
      if (!target.isFile() || (requireSizeLimit && target.size > MAX_FILE_BYTES)) return;
      return resolved;
    } catch {
      // Broken links and inaccessible entries cannot supply setup hints.
      return undefined;
    }
  }

  return {
    file: (name: string) => safePath(name, "file") !== undefined,
    directory: (name: string) => safePath(name, "directory") !== undefined,
    realFile: (name: string) => safePath(name, "file", { forbidLeafSymlink: true }) !== undefined,
    realDirectory: (name: string) => safePath(name, "directory", { forbidLeafSymlink: true }) !== undefined,
    hasPythonTests(): boolean {
      const testsDir = safePath("tests", "directory");
      if (!testsDir) return false;
      const visited = new Set<string>([testsDir]);
      const queue: Array<{ rel: string; dir: string; depth: number }> = [{ rel: "tests", dir: testsDir, depth: 0 }];
      let seen = 0;
      while (queue.length > 0) {
        const current = queue.shift()!;
        let entries: string[];
        try {
          entries = fs.readdirSync(current.dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          if (++seen > 200) return false;
          const relEntry = path.join(current.rel, name);
          if (/^(?:test_.*\.py|.*_test\.py)$/i.test(name) && safePath(relEntry, "file") !== undefined) {
            return true;
          }
          if (current.depth < 4) {
            const subDir = safePath(relEntry, "directory");
            if (subDir && !visited.has(subDir)) {
              visited.add(subDir);
              queue.push({ rel: relEntry, dir: subDir, depth: current.depth + 1 });
            }
          }
        }
      }
      return false;
    },
    read(name: string): string | undefined {
      const resolved = safePath(name, "file", { requireSizeLimit: true });
      if (!resolved) return;
      try {
        return fs.readFileSync(resolved, "utf8");
      } catch {
        // A manifest can disappear or become unreadable after the metadata check.
        return undefined;
      }
    }
  };
}

type Repository = ReturnType<typeof repository>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPackage(repo: Repository) {
  const source = repo.read("package.json");
  if (!source) return;
  try {
    const pkg: unknown = JSON.parse(source);
    return isObject(pkg) ? pkg : undefined;
  } catch {
    // An unfinished package.json should not prevent detecting other stacks.
    return undefined;
  }
}

function command(command: string, ...args: string[]): AcpCommandSpec {
  return { command, args, timeoutSec: 300 };
}

function packageManager(repo: Repository, pkg: Record<string, unknown>) {
  if (repo.file("pnpm-lock.yaml")) return { pm: "pnpm", hasLockfile: true } as const;
  if (repo.file("yarn.lock")) return { pm: "yarn", hasLockfile: true } as const;
  if (repo.file("bun.lock") || repo.file("bun.lockb")) return { pm: "bun", hasLockfile: true } as const;
  if (repo.file("pnpm-workspace.yaml")) return { pm: "pnpm", hasLockfile: false } as const;
  const declared = typeof pkg.packageManager === "string"
    ? /^(pnpm|yarn|bun|npm)(?:@|$)/i.exec(pkg.packageManager.trim())?.[1]?.toLowerCase()
    : undefined;
  if (declared === "pnpm" || declared === "yarn" || declared === "bun") {
    return { pm: declared, hasLockfile: false } as const;
  }
  return { pm: "npm", hasLockfile: repo.file("package-lock.json") || repo.file("npm-shrinkwrap.json") } as const;
}

function nodeSetup(repo: Repository, pkg: Record<string, unknown>) {
  const { pm, hasLockfile } = packageManager(repo, pkg);
  const monorepo = Boolean(pkg.workspaces) ||
    ["pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json"].some(repo.file);
  const linked = !monorepo && repo.realDirectory("node_modules");
  const installArgs = pm !== "npm"
    ? (hasLockfile ? ["install", "--frozen-lockfile"] : ["install"])
    : [hasLockfile ? "ci" : "install"];
  const scripts = isObject(pkg.scripts) ? pkg.scripts : {};
  const hasScript = (name: string) => {
    const script = scripts[name];
    return typeof script === "string" && script.trim().length > 0;
  };
  return {
    bootstrap: {
      link: linked ? ["node_modules"] : [],
      prepareCommands: linked ? [] : [command(pm, ...installArgs)]
    },
    build: ["build", "typecheck"].filter(hasScript).map(name => command(pm, "run", name)),
    lint: hasScript("lint") ? [command(pm, "run", "lint")] : [],
    test: typeof scripts.test === "string" && !isNpmNoTestStub(scripts.test)
      ? [command(pm, "run", "test")] : []
  };
}

function pythonSetup(repo: Repository) {
  const hasUv = repo.file("uv.lock");
  const hasIni = repo.file("pytest.ini");
  if (!hasUv && !hasIni && !repo.file("pyproject.toml")) return;
  const text = repo.read("pyproject.toml") ?? "";
  const hasPytest = hasIni || /\bpytest\b/i.test(text) || repo.hasPythonTests();
  const hasRuff = repo.file("ruff.toml") || repo.file(".ruff.toml") || /\bruff\b/i.test(text);
  const run = (tool: string, ...args: string[]) =>
    hasUv ? command("uv", "run", tool, ...args) : command(tool, ...args);
  return {
    test: hasPytest ? [run("pytest")] : [],
    lint: hasRuff ? [run("ruff", "check", ".")] : []
  };
}

function environment(root: string, repo: Repository) {
  const names = fs.readdirSync(root);
  const extras = [
    ...(repo.directory("secrets") ? ["secrets/**"] : []),
    ...[".p12", ".pfx"].filter(ext => names.some(name => name.toLowerCase().endsWith(ext) && repo.file(name)))
      .map(ext => "*" + ext),
    ...["id_rsa", "id_ed25519"].filter(prefix => names.some(name => name.toLowerCase().startsWith(prefix)))
      .map(prefix => prefix + "*")
  ];
  return {
    template: repo.realFile(".env.example") ? ".env.example" : null,
    // Explicit certificate rules would block bundled certificates in node_modules.
    denyPaths: extras.length === 0
      ? [...DEFAULT_DENY_PATHS]
      : [...DEFAULT_DENY_PATHS.filter(p => p !== "*.pem" && p !== "*.key"), ...extras]
  };
}

export function detectProjectSetup(repoPath: string): SetupProposal {
  const root = fs.realpathSync(repoPath);
  const repo = repository(root);
  const exists = fs.lstatSync(path.join(repoPath, ".acp.yaml"), { throwIfNoEntry: false }) !== undefined;
  const pkg = readPackage(repo);
  const node = pkg && nodeSetup(repo, pkg);
  const python = pythonSetup(repo);
  const go = repo.file("go.mod");
  const rust = repo.file("Cargo.toml");
  const stacks: SetupStack[] = [
    ...(node ? ["node" as const] : []),
    ...(python ? ["python" as const] : []),
    ...(go ? ["go" as const] : []),
    ...(rust ? ["rust" as const] : [])
  ];
  const setup = AcpProjectConfigSchema.parse({
    version: 1,
    bootstrap: node?.bootstrap,
    env: environment(root, repo),
    verify: {
      build: node?.build ?? [],
      lint: [...(node?.lint ?? []), ...(python?.lint ?? [])],
      test: [
        ...(node?.test ?? []),
        ...(python?.test ?? []),
        ...(go ? [command("go", "test", "./...")] : []),
        ...(rust ? [command("cargo", "test")] : [])
      ]
    }
  });
  return { exists, stacks, setup };
}

function publishYaml(tmpPath: string, filePath: string, yaml: string) {
  const fd = fs.openSync(tmpPath, "wx");
  try {
    try {
      fs.writeFileSync(fd, yaml, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmpPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
      const fallbackFd = fs.openSync(filePath, "wx");
      let completed = false;
      try {
        fs.writeFileSync(fallbackFd, yaml, "utf8");
        fs.fsyncSync(fallbackFd);
        completed = true;
      } finally {
        fs.closeSync(fallbackFd);
        if (!completed) {
          try {
            fs.unlinkSync(filePath);
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
          }
        }
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function writeAcpYamlExclusive(repoPath: string, setup: AcpProjectConfig): string {
  const validated = AcpProjectConfigSchema.parse(setup);
  const yaml = stringify(validated);
  const filePath = path.join(repoPath, ".acp.yaml");
  const tmpPath = path.join(repoPath, `.acp.yaml.${process.pid}.${randomUUID()}.tmp`);
  try {
    publishYaml(tmpPath, filePath, yaml);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw Object.assign(new Error(".acp.yaml already exists"), { code: "CONFLICT" });
    }
    throw error;
  }
  return filePath;
}
