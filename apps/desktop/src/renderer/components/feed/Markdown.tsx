import { Children, createContext, isValidElement, memo, useContext, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { GithubEntitySummary } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { remarkEntityChips, type EntityChipData, type EntityParseContext } from "@/lib/entity-chips";
import { splitMarkdownStreamBlocks } from "@/lib/markdown-stream-blocks";
import { remarkKeepWindowsPaths } from "@/lib/markdown-windows-paths";
import { EntityChip, type EntityChipProps } from "./EntityChip";

function textOf(node: ReactNode): string {
  return Children.toArray(node).map((child) =>
    isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : String(child)).join("");
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const code = Children.toArray(children)[0];
  const language = isValidElement<{ className?: string }>(code) ? /language-(\S+)/.exec(code.props.className ?? "")?.[1] : undefined;
  const text = textOf(children).replace(/\n$/, "");
  return (
    <div className="my-2 overflow-hidden rounded-lg border bg-card">
      <div className="flex items-center justify-between gap-2 py-1 pr-1 pl-3 text-xs text-subtle-foreground">
        <span>{language ?? "text"}</span>
        <Button type="button" size="xs" variant="ghost" onClick={() => void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })}>{copied ? "Copied" : "Copy"}</Button>
      </div>
      <pre className="overflow-x-auto border-t px-3 py-2 font-mono text-xs leading-5">{text}</pre>
    </div>
  );
}

interface MarkdownEntityContextValue {
  entitySummaries?: Readonly<Record<string, GithubEntitySummary>>;
  parentSuffixByPath?: ReadonlyMap<string, string>;
  onOpenGithub?: EntityChipProps["onOpenGithub"];
  onOpenFile?: EntityChipProps["onOpenFile"];
  onOpenVaultNote?: EntityChipProps["onOpenVaultNote"];
}

const MarkdownEntityContext = createContext<MarkdownEntityContextValue>({});

function parseEntity(raw: unknown): EntityChipData | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as EntityChipData;
  } catch {
    return null;
  }
}

function QuiverEntityNode({ node }: { node?: { properties?: Record<string, unknown> } }) {
  const ctx = useContext(MarkdownEntityContext);
  const entity = parseEntity(node?.properties?.["data-entity"] ?? node?.properties?.dataEntity);
  if (!entity) return null;
  const summary = entity.kind === "file" ? null : ctx.entitySummaries?.[entity.key] ?? null;
  return (
    <EntityChip
      entity={entity}
      summary={summary}
      parentSuffixByPath={ctx.parentSuffixByPath}
      onOpenGithub={ctx.onOpenGithub}
      onOpenFile={ctx.onOpenFile}
      onOpenVaultNote={ctx.onOpenVaultNote}
    />
  );
}

const baseComponents: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ children }) => <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.9em]">{children}</code>,
  // The window blocks navigation, so an address is shown to be read and copied.
  a: ({ href, node, children }) => {
    const label = textOf(children);
    const path = node?.properties.dataWindowsPath;
    const address = typeof path === "string" ? path : href;
    return <span>{children}{address && address !== label && address !== `mailto:${label}` && <span className="break-all text-muted-foreground"> ({address})</span>}</span>;
  },
  img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
  h1: ({ children }) => <h2 className="mt-4 mb-1 text-base font-semibold">{children}</h2>,
  h2: ({ children }) => <h3 className="mt-4 mb-1 text-[15px] font-semibold">{children}</h3>,
  h3: ({ children }) => <h4 className="mt-3 mb-1 font-semibold">{children}</h4>,
  p: ({ children }) => <p className="my-2 whitespace-pre-wrap">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc pl-5">{children}</ul>,
  ol: ({ children, start }) => <ol start={start} className="my-2 list-decimal pl-5">{children}</ol>,
  li: ({ children }) => <li className="my-0.5">{children}</li>,
  blockquote: ({ children }) => <blockquote className="my-2 border-l pl-3 text-muted-foreground">{children}</blockquote>,
  table: ({ children }) => <div className="my-2 overflow-x-auto"><table className="w-full text-left text-[13px]">{children}</table></div>,
  th: ({ children }) => <th className="border-b px-2 py-1 font-semibold">{children}</th>,
  td: ({ children }) => <td className="border-b px-2 py-1 align-top">{children}</td>,
  hr: () => <hr className="my-4" />
};

const entityComponents: Components = {
  ...baseComponents,
  "quiver-entity": QuiverEntityNode
} as Components;

const baseRemarkPlugins = [remarkGfm, remarkKeepWindowsPaths];

type RemarkPlugins = NonNullable<Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]>;

const MarkdownBlock = memo(({ text, remarkPlugins, components }: {
  text: string;
  remarkPlugins: RemarkPlugins;
  components: Components;
}) => (
  <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
    {text}
  </ReactMarkdown>
));

export interface MarkdownProps {
  text: string;
  entityContext?: EntityParseContext;
  entitySummaries?: Readonly<Record<string, GithubEntitySummary>>;
  parentSuffixByPath?: ReadonlyMap<string, string>;
  onOpenGithub?: EntityChipProps["onOpenGithub"];
  onOpenFile?: EntityChipProps["onOpenFile"];
  onOpenVaultNote?: EntityChipProps["onOpenVaultNote"];
}

/** A reply as written: formatting only, nothing that loads or navigates. */
export function Markdown({
  text,
  entityContext,
  entitySummaries,
  parentSuffixByPath,
  onOpenGithub,
  onOpenFile,
  onOpenVaultNote
}: MarkdownProps) {
  const hasEntityContext = Boolean(entityContext);
  const workspaceRoot = entityContext?.workspaceRoot ?? null;
  const vaultRoot = entityContext?.vaultRoot ?? null;
  const defaultRepo = entityContext?.defaultRepo ?? null;
  const attachedKey = entityContext?.attachedFolders?.join("\0") ?? "";
  const remarkPlugins = useMemo<RemarkPlugins>(() => {
    if (!hasEntityContext) return baseRemarkPlugins;
    return [
      ...baseRemarkPlugins,
      () => remarkEntityChips({
        workspaceRoot,
        vaultRoot,
        defaultRepo,
        attachedFolders: attachedKey ? attachedKey.split("\0") : []
      })
    ];
  }, [hasEntityContext, workspaceRoot, vaultRoot, defaultRepo, attachedKey]);

  const entityCtxValue = useMemo<MarkdownEntityContextValue>(
    () => ({ entitySummaries, parentSuffixByPath, onOpenGithub, onOpenFile, onOpenVaultNote }),
    [entitySummaries, parentSuffixByPath, onOpenGithub, onOpenFile, onOpenVaultNote]
  );

  const components = hasEntityContext ? entityComponents : baseComponents;
  const split = useMemo(() => splitMarkdownStreamBlocks(text), [text]);
  const body = (
    <div className="min-w-0 break-words text-sm leading-6 [&>:first-child]:mt-0 [&>:last-child]:mb-0">
      {split && split.finished.length > 0 ? (
        <>
          {split.finished.map((block, index) => (
            <MarkdownBlock key={index} text={block} remarkPlugins={remarkPlugins} components={components} />
          ))}
          {split.tail ? (
            <MarkdownBlock key={split.finished.length} text={split.tail} remarkPlugins={remarkPlugins} components={components} />
          ) : null}
        </>
      ) : <MarkdownBlock key={0} text={text} remarkPlugins={remarkPlugins} components={components} />}
    </div>
  );

  return hasEntityContext
    ? <MarkdownEntityContext.Provider value={entityCtxValue}>{body}</MarkdownEntityContext.Provider>
    : body;
}
