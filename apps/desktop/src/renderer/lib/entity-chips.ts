import { githubEntityKey, GithubEntityRefSchema, MAX_GITHUB_ENTITY_REFS, type GithubEntityRef } from "@acp/shared";
import { splitAttachmentRefs } from "./attachments";
import { isAbsoluteFilePath, isWindowsPath, parseFileLocation } from "./file-links";

export interface EntityParseContext {
  workspaceRoot?: string | null;
  vaultRoot?: string | null;
  attachedFolders?: readonly string[];
  defaultRepo?: string | null;
}

export type EntityChipData =
  | { kind: "pr"; key: string; number: number; repo?: string; url: string | null; label: string }
  | { kind: "issue"; key: string; number: number; repo?: string; url: string | null; label: string }
  | { kind: "release"; key: string; tag: string; repo?: string; url: string | null; label: string }
  | { kind: "run"; key: string; id: number; repo?: string; url: string | null; label: string }
  | { kind: "commit"; key: string; sha: string; repo?: string; url: string | null; label: string }
  | { kind: "file"; path: string; line?: number; column?: number; endLine?: number; isVault: boolean; label: string };

export type EntitySegment = { type: "text"; value: string } | { type: "entity"; entity: EntityChipData };

const tag = String.raw`(?!-)(?:[a-z0-9._/+@-]|%[0-9a-f]{2}){1,128}(?<!\.)(?![\w/+@%-]|\.\w)`;
const sha = String.raw`[a-f0-9]{7,40}\b`;
const url = String.raw`\bhttps://github\.com/[a-z0-9_.-]+/[a-z0-9_.-]+/(?:pull/\d+|issues/\d+|releases/tag/${tag}|actions/runs/\d{7,}|commit/${sha})(?![\w/])`;
const exactUrl = new RegExp(String.raw`^https://github\.com/[a-z0-9_.-]+/[a-z0-9_.-]+/(?:pull/\d+|issues/\d+|releases/tag/${tag}|actions/runs/\d{7,}|commit/${sha})$`, "i");
const proseTag = String.raw`(?:v\d[\w.+-]*|\d+\.\d+[\w.+-]*)(?<!\.)`;
const references = [
  `(?<url>${url})`,
  String.raw`\b(?:pr|pull[ \t]+request)[ \t]+#(?<pr>\d+)\b(?:[ \t]*[–-][ \t]*#?(?<end>\d+)\b)?`,
  String.raw`\bissue[ \t]+#(?<issue>\d+)\b`,
  String.raw`\brelease[ \t]+(?<tag>${proseTag})(?![\w/+@-]|\.\w)`,
  String.raw`\b(?:ci[ \t]+run[ \t]+#?|run[ \t]+#)(?<run>\d{7,})\b`,
  String.raw`\bcommit[ \t]+(?<sha>${sha})`,
];

function decodeReleaseTag(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.startsWith("-") || decoded.includes("\\")) return null;
    const parts = decoded.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return null;
    return decoded;
  } catch {
    return null;
  }
}

function urlRef(value: string): GithubEntityRef | null {
  if (!exactUrl.test(value)) return null;
  const [, , , owner, name, route, ...parts] = value.split("/");
  if (!owner || !name || !route || [owner, name].some((part) => part === "." || part === "..")) return null;
  const repo = owner + "/" + name;
  switch (route.toLowerCase()) {
    case "pull": return { kind: "pr", number: Number(parts[0]), repo };
    case "issues": return { kind: "issue", number: Number(parts[0]), repo };
    case "releases": {
      const decoded = decodeReleaseTag(parts.slice(1).join("/"));
      return decoded ? { kind: "release", tag: decoded, repo } : null;
    }
    case "actions": return { kind: "run", id: Number(parts[1]), repo };
    case "commit": return { kind: "commit", sha: parts[0]!, repo };
    default: return null;
  }
}

function matchedRefs(groups: Record<string, string>): GithubEntityRef[] {
  if (groups.url) {
    const ref = urlRef(groups.url);
    return ref ? [ref] : [];
  }
  if (groups.pr) {
    const start = Number(groups.pr);
    const end = Number(groups.end ?? start);
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) return [];
    const count = Math.min(10, end - start + 1);
    return Array.from({ length: count }, (_, index) => ({ kind: "pr", number: start + index }));
  }
  if (groups.issue) return [{ kind: "issue", number: Number(groups.issue) }];
  if (groups.run) return [{ kind: "run", id: Number(groups.run) }];
  if (groups.sha) return [{ kind: "commit", sha: groups.sha }];
  return groups.tag ? [{ kind: "release", tag: groups.tag }] : [];
}

function validRef(ref: GithubEntityRef): boolean {
  if (ref.kind === "release") return !ref.tag.includes("..");
  if (ref.kind === "commit") return true;
  const number = ref.kind === "run" ? ref.id : ref.number;
  return Number.isSafeInteger(number) && number > 0;
}

function labelFor(ref: GithubEntityRef): string {
  switch (ref.kind) {
    case "pr": return "PR #" + ref.number;
    case "issue": return "Issue #" + ref.number;
    case "release": return "Release " + ref.tag;
    case "run": return "CI run " + ref.id;
    case "commit": return "Commit " + ref.sha;
  }
}

const extension = String.raw`\.(?:md|tsx?|jsx?|mjs|cjs|json|ya?ml|toml|css|html|sql|py|go|rs|sh|ps1|txt|xml|csv)`;
const suffix = String.raw`${extension}(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)?(?![\p{L}\p{N}_/\\:]|\.\w)`;

function rootPrefix(root: string): string {
  const trimmed = root.replace(/[/\\]+$/, "");
  const escaped = isWindowsPath(root)
    ? trimmed.replace(/[.*+?^$()|[\]{}]/g, "\\$&").replace(/[/\\]/g, "[/\\\\]")
    : trimmed.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return escaped + (isWindowsPath(root) ? String.raw`[/\\]` : "/");
}

function patterns(ctx: EntityParseContext): RegExp {
  const roots = [ctx.vaultRoot, ctx.workspaceRoot, ...(ctx.attachedFolders ?? [])]
    .filter((root): root is string => Boolean(root?.trim()))
    .sort((a, b) => b.length - a.length);
  const alternatives = [...references, String.raw`\b[a-z][\w+.-]*://[^\s<>"']+`];
  if (roots.length) {
    const prefixes = roots.map(rootPrefix).join("|");
    alternatives.push(String.raw`(?<![\w/\\])(?<absolute>(?:${prefixes})[^\r\n<>"|:]*?${suffix})`);
  }
  if (ctx.workspaceRoot?.trim()) {
    const part = String.raw`[\p{L}\p{N}\p{M}\p{So}_.@+-]+`;
    alternatives.push(String.raw`(?<![\p{L}\p{N}\p{M}\p{So}_.@+/\\:-])(?<relative>(?:${part}[/\\])+${part}${suffix})`);
  }
  return new RegExp(alternatives.join("|"), "giu");
}

function insideRoot(path: string, root: string): boolean {
  const prefix = root.replace(/[/\\]+$/, "") + "/";
  const normalized = path.replaceAll("\\", "/");
  const expected = prefix.replaceAll("\\", "/");
  return isWindowsPath(root)
    ? normalized.toLowerCase().startsWith(expected.toLowerCase())
    : normalized.startsWith(expected);
}

function fileChip(value: string, ctx: EntityParseContext, relative: boolean): EntityChipData | null {
  const position = parseFileLocation(value);
  const { path } = position;
  if (path.split(/[/\\]/).includes("..")) return null;
  const roots = [ctx.vaultRoot, ctx.workspaceRoot, ...(ctx.attachedFolders ?? [])];
  if (!relative && !roots.some((root) => root?.trim() && insideRoot(path, root))) return null;
  if (relative && isAbsoluteFilePath(path)) return null;
  const root = ctx.workspaceRoot ?? "";
  const separator = isWindowsPath(root) ? "\\" : "/";
  const fullPath = relative
    ? root.replace(/[/\\]+$/, "") + separator + path.replace(/[/\\]/g, separator)
    : path;
  return {
    ...position, kind: "file", path: fullPath, label: value,
    isVault: Boolean(ctx.vaultRoot?.trim() && insideRoot(fullPath, ctx.vaultRoot)),
  };
}

export function attachmentChip(name: string): EntityChipData {
  return { kind: "file", path: name, isVault: false, label: name };
}

export function parseEntitySegments(text: string, ctx: EntityParseContext): EntitySegment[] {
  return splitAttachmentRefs(text).flatMap((part): EntitySegment[] => part.type === "attachment"
    ? [{ type: "entity", entity: attachmentChip(part.name) }]
    : parseProseEntities(part.value, ctx));
}

function parseProseEntities(text: string, ctx: EntityParseContext): EntitySegment[] {
  const segments: EntitySegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(patterns(ctx))) {
    const groups = match.groups!;
    const chips: EntityChipData[] = matchedRefs(groups).filter(validRef).map((ref) => ({
      ...ref, key: githubEntityKey(ref, ctx.defaultRepo), url: groups.url ?? null, label: labelFor(ref),
    }));
    if (groups.absolute || groups.relative) {
      const file = fileChip(match[0], ctx, Boolean(groups.relative));
      if (file) chips.push(file);
    }
    if (!chips.length) continue;
    if (match.index > cursor) segments.push({ type: "text", value: text.slice(cursor, match.index) });
    for (const [index, entity] of chips.entries()) {
      if (index) segments.push({ type: "text", value: "–" });
      segments.push({ type: "entity", entity });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) segments.push({ type: "text", value: text.slice(cursor) });
  return segments;
}

export function matchInlineCodeEntity(code: string, ctx: EntityParseContext): EntityChipData | null {
  const parts = parseEntitySegments(code.trim(), ctx);
  return parts.length === 1 && parts[0]?.type === "entity" ? parts[0].entity : null;
}

function withoutFences(markdown: string): string {
  let fence = "";
  return markdown.split(/\r\n?|\n/).map((line) => {
    const content = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    if (fence) {
      const close = /^ {0,3}(\x60+|~+)[ \t]*$/.exec(content)?.[1];
      if (close?.startsWith(fence)) fence = "";
      return "";
    }
    fence = /^ {0,3}(\x60{3,}(?![^\x60]*\x60)|~{3,})/.exec(content)?.[1] ?? "";
    return fence ? "" : line;
  }).join("\n");
}

export function extractGithubEntityRefs(
  markdown: string,
  defaultRepo?: string | null,
  limit = MAX_GITHUB_ENTITY_REFS
): GithubEntityRef[] {
  const refs = new Map<string, GithubEntityRef>();
  for (const match of withoutFences(markdown).matchAll(patterns({}))) {
    for (const ref of matchedRefs(match.groups!).filter((item) => validRef(item) && GithubEntityRefSchema.safeParse(item).success)) {
      const key = githubEntityKey(ref, defaultRepo);
      if (!refs.has(key)) refs.set(key, ref);
      if (refs.size >= limit) return [...refs.values()];
    }
  }
  return [...refs.values()];
}

interface MarkdownNode {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

function linkEntity(node: MarkdownNode, ctx: EntityParseContext): EntityChipData | null {
  if (node.type !== "link" || typeof node.url !== "string") return null;
  const ref = urlRef(node.url);
  if (!ref || !validRef(ref)) return null;
  const text = (node.children ?? []).map((child) => child.value ?? "").join("").trim();
  if (text && text !== node.url) return null;
  return { ...ref, key: githubEntityKey(ref, ctx.defaultRepo), url: node.url, label: labelFor(ref) };
}

function entityNode(entity: EntityChipData): MarkdownNode {
  return {
    type: "quiverEntity",
    data: { hName: "quiver-entity", hProperties: { "data-entity": JSON.stringify(entity) } },
  };
}

export function remarkEntityChips(ctx: EntityParseContext): (tree: unknown) => void {
  const excluded = new Set(["code", "linkReference", "definition", "quiverEntity"]);
  function visit(node: MarkdownNode): MarkdownNode[] {
    if (excluded.has(node.type)) return [node];
    if (node.type === "link") {
      const entity = linkEntity(node, ctx);
      return entity ? [entityNode(entity)] : [node];
    }
    if (node.type === "inlineCode" && typeof node.value === "string") {
      const entity = matchInlineCodeEntity(node.value, ctx);
      return entity ? [entityNode(entity)] : [node];
    }
    if (node.type === "text" && typeof node.value === "string") {
      const parts = parseEntitySegments(node.value, ctx);
      if (parts.some((part) => part.type === "entity")) {
        return parts.map((part) => part.type === "entity" ? entityNode(part.entity) : part);
      }
    }
    if (Array.isArray(node.children)) node.children = node.children.flatMap(visit);
    return [node];
  }
  return (tree) => {
    if (tree && typeof tree === "object" && "type" in tree) visit(tree as MarkdownNode);
  };
}
