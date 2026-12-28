import { Children, isValidElement, memo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { splitMarkdownStreamBlocks } from "@/lib/markdown-stream-blocks";
import { remarkKeepWindowsPaths } from "@/lib/markdown-windows-paths";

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

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ children }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">{children}</code>,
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

const remarkPlugins = [remarkGfm, remarkKeepWindowsPaths];

const MarkdownBlock = memo(({ text }: { text: string }) => (
  <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
    {text}
  </ReactMarkdown>
));

/** A reply as written: formatting only, nothing that loads or navigates. */
export function Markdown({ text }: { text: string }) {
  const split = splitMarkdownStreamBlocks(text);
  return (
    <div className="min-w-0 break-words text-sm leading-6 [&>:first-child]:mt-0 [&>:last-child]:mb-0">
      {split && split.finished.length > 0 ? (
        <>
          {split.finished.map((block, index) => <MarkdownBlock key={index} text={block} />)}
          {split.tail ? <MarkdownBlock key={split.finished.length} text={split.tail} /> : null}
        </>
      ) : <MarkdownBlock key={0} text={text} />}
    </div>
  );
}
