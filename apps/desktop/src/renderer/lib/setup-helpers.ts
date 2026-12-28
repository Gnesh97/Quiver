import {
  AcpCommandSpecSchema,
  AcpProjectConfigSchema,
  PLAIN_WORD,
  SafeRelPathSchema,
  type AcpCommandSpec,
  type AcpProjectConfig,
  type SetupInput,
  type SetupProposal,
  type SetupStack
} from "@acp/shared";

export const SETUP_DISMISSED_KEY = "quiver.setupDismissed";

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

export function parseCommandLine(line: string): Result<{ spec: AcpCommandSpec }> {
  const [command, ...args] = line.trim().split(/\s+/);
  if (!command) return { ok: false, error: "Enter a command." };

  const badToken = [command, ...args].find(token => !PLAIN_WORD.test(token));
  if (badToken) {
    return { ok: false, error: 'Remove quotes or special characters from "' + badToken + '".' };
  }

  const parsed = AcpCommandSpecSchema.safeParse({ command, args, timeoutSec: 300 });
  if (parsed.success) return { ok: true, spec: parsed.data };

  const path = parsed.error.issues[0]?.path;
  if (path?.[0] === "command") {
    return { ok: false, error: "Use at most 200 characters for the command name." };
  }
  if (path?.length === 1) {
    return { ok: false, error: "Use at most 64 arguments per command." };
  }
  return { ok: false, error: "Use at most 1000 characters per argument." };
}

function nonBlankLines(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export function parseCommandLines(text: string): Result<{ specs: AcpCommandSpec[] }> {
  const specs: AcpCommandSpec[] = [];
  for (const line of nonBlankLines(text)) {
    const result = parseCommandLine(line);
    if (!result.ok) return result;
    specs.push(result.spec);
  }
  return { ok: true, specs };
}

export function formatCommand(spec: AcpCommandSpec): string {
  return [spec.command, ...spec.args].join(" ");
}

export function formatCommands(specs: AcpCommandSpec[]): string {
  return specs.map(formatCommand).join("\n");
}

export function parsePathLines(text: string, validateSafeRel: boolean): Result<{ paths: string[] }> {
  const paths = nonBlankLines(text);
  for (const path of paths) {
    if (validateSafeRel && !SafeRelPathSchema.safeParse(path).success) {
      return { ok: false, error: "Use a folder path inside the project with at most 500 characters and no .. segments." };
    }
    if (!validateSafeRel && path.length > 200) {
      return { ok: false, error: "Use at most 200 characters per blocked path." };
    }
  }
  return { ok: true, paths };
}

export function stackLabel(stack: SetupStack): string {
  return { node: "Node.js", python: "Python", go: "Go", rust: "Rust" }[stack];
}

export function shouldOfferSetup(input: {
  proposal: SetupProposal | null;
  workspaceId: string;
  dismissedIds: ReadonlySet<string>;
}): boolean {
  const { proposal, workspaceId, dismissedIds } = input;
  return Boolean(workspaceId && proposal && !proposal.exists && !dismissedIds.has(workspaceId));
}

export function loadDismissedSetupIds(storage?: Pick<Storage, "getItem">): Set<string> {
  try {
    const source = storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    const value: unknown = JSON.parse(source?.getItem(SETUP_DISMISSED_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter(id => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export function dismissSetupId(
  ids: ReadonlySet<string>,
  workspaceId: string,
  storage?: Pick<Storage, "setItem">
): Set<string> {
  const next = new Set([...ids, workspaceId]);
  try {
    const target = storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    target?.setItem(SETUP_DISMISSED_KEY, JSON.stringify([...next]));
  } catch {
    // Keep the dismissal for this session when storage is unavailable.
  }
  return next;
}

export interface SetupDraft {
  link: string;
  prepare: string;
  build: string;
  lint: string;
  test: string;
  denyPaths: string;
  approve: boolean;
}

export function draftFromSetup(setup: AcpProjectConfig): SetupDraft {
  return {
    link: setup.bootstrap.link.join("\n"),
    prepare: formatCommands(setup.bootstrap.prepareCommands),
    build: formatCommands(setup.verify.build),
    lint: formatCommands(setup.verify.lint),
    test: formatCommands(setup.verify.test),
    denyPaths: setup.env.denyPaths.join("\n"),
    approve: false
  };
}

const fieldLabels: Record<string, string> = {
  link: "Link folders",
  prepareCommands: "Prepare commands",
  build: "Build commands",
  lint: "Lint commands",
  test: "Test commands",
  denyPaths: "Blocked paths"
};

export function buildSetupFromDraft(base: AcpProjectConfig, draft: SetupDraft): Result<{ input: SetupInput }> {
  const link = parsePathLines(draft.link, true);
  if (!link.ok) return link;
  const prepare = parseCommandLines(draft.prepare);
  if (!prepare.ok) return prepare;
  const build = parseCommandLines(draft.build);
  if (!build.ok) return build;
  const lint = parseCommandLines(draft.lint);
  if (!lint.ok) return lint;
  const test = parseCommandLines(draft.test);
  if (!test.ok) return test;
  const denyPaths = parsePathLines(draft.denyPaths, false);
  if (!denyPaths.ok) return denyPaths;

  const parsed = AcpProjectConfigSchema.safeParse({
    version: 1,
    bootstrap: { ...base.bootstrap, link: link.paths, prepareCommands: prepare.specs },
    env: { ...base.env, denyPaths: denyPaths.paths },
    verify: { build: build.specs, lint: lint.specs, test: test.specs }
  });
  if (parsed.success) return { ok: true, input: { setup: parsed.data, approve: draft.approve } };

  const issue = parsed.error.issues[0];
  if (issue?.code === "too_big" && issue.origin === "array") {
    const label = fieldLabels[String(issue.path[1])];
    if (label) return { ok: false, error: label + " can have at most " + issue.maximum + " entries." };
  }
  return { ok: false, error: "Check the project settings and try again." };
}
