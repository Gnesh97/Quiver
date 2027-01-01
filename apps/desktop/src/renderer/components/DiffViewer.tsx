import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { CreateDiffCommentInput, DiffComment } from "@acp/shared";
import { SafeRelPathSchema, WRITERS } from "@acp/shared";
import { isTestChangedFile, summarizeChangedFiles } from "../lib/changed-file-kind";
import {
  areAllDiffFilesCollapsed, autoCollapsedReason, defaultCollapsedKeys, toggleAllDiffFiles, withNewFilesFolded
} from "../lib/diff-collapse";
import {
  buildSplitRows, expandHunkGap, filterUnifiedLines, groupFilesByDir, isOversizedLine, parseUnifiedDiff,
  reproducesPatch, type DiffHunk, type DiffLine, type ParsedDiffFile, type WordDiffPart
} from "../lib/diff-model";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";
import { Hint, keys } from "@/components/Hint";
import { SkeletonLines } from "@/components/ui/skeleton";

export interface DiffViewerProps {
  diff: string;
  loading: boolean;
  loadError: string | null;
  onRetry: () => void;
  canOpenWorktree: boolean;
  terminalOpen: boolean;
  comments: DiffComment[];
  canComment: boolean;
  submittingComment: boolean;
  onLoadFileContents?: (filePath: string, oldPath?: string) => Promise<Contents>;
  onOpenVsCode: () => void;
  onToggleTerminal: () => void;
  onCreateComment: (input: CreateDiffCommentInput) => Promise<void>;
  onResolveComment: (commentId: string) => Promise<void>;
  onFixComment: (commentId: string) => Promise<void>;
}

const commentStatusClasses: Record<DiffComment["status"], string> = {
  open: "border-attention/40 bg-attention/10 text-attention",
  addressed: "border-border bg-secondary text-foreground",
  resolved: "border-ready/40 bg-ready/10 text-ready"
};

type Selection = Omit<CreateDiffCommentInput, "body" | "triggerFix">;
type Contents = { oldContents: string; newContents: string };
type Mode = "unified" | "split";
type DiffFile = ParsedDiffFile & { metadata: string[] };
type DisplayLine = DiffLine & { anchor: number; parts?: WordDiffPart[] };
type DisplayRow = { left: DisplayLine | null; right?: DisplayLine | null };
type ActiveSelection = { comment: Selection; first: DisplayLine; last: DisplayLine };
const INITIAL_VISIBLE_ROWS = 400;
const modeKey = "quiver.diffViewMode";

function parseFiles(diff: string): DiffFile[] {
  return diff.split(/(?<=\n)(?=diff --git )/).flatMap((section) => parseUnifiedDiff(section).map((file) => ({
    ...file,
    metadata: file.binary || file.hunks.length ? [] : section.split(/\r?\n/).filter((line) =>
      /^(?:old mode|new mode|deleted file mode|new file mode|index|similarity index|dissimilarity index|copy from|copy to) |^# /.test(line))
  })));
}

function initialMode(): Mode {
  try {
    return localStorage.getItem(modeKey) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

function Counts({ additions, deletions }: Pick<ParsedDiffFile, "additions" | "deletions">) {
  return <span className="shrink-0 tabular-nums">
    <span className="text-ready">+{additions}</span>{" "}<span className="text-failed">-{deletions}</span>
  </span>;
}

function Status({ status }: Pick<ParsedDiffFile, "status">) {
  const colors = { A: "text-ready", M: "text-working", D: "text-failed", R: "text-attention" };
  return <span className={"shrink-0 rounded bg-secondary px-1 font-mono " + colors[status]}>{status}</span>;
}

function CopyPath({ path }: { path: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
  }

  return <Button size="sm" variant="ghost" type="button" onClick={copy}>{feedback || "Copy path"}</Button>;
}

function tint(text: string) {
  const tokens = /(\/\/.*|#.*|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(const|let|var|function|class|return|if|else|for|while|import|export|from|async|await|type|interface|def|true|false|null|new|throw|try|catch)\b|\b(\d+(?:\.\d+)?)\b/g;
  const colors = ["text-muted-foreground", "text-ready", "text-working", "text-attention"];
  const spans = [];
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    const color = colors[match.slice(1).findIndex(Boolean)];
    spans.push(text.slice(offset, match.index), <span key={match.index} className={color}>{match[0]}</span>);
    offset = match.index + match[0].length;
  }
  return spans.length ? [...spans, text.slice(offset)] : text;
}

function lineText(line: DiffLine, parts?: WordDiffPart[]) {
  if (isOversizedLine(line.text)) {
    return <>
      <span aria-hidden="true">{line.text.slice(0, 200)}… </span>
      <span role="note">Line too long to display safely.</span>
    </>;
  }
  const render = (text: string) => line.text.length > 2000 ? text : tint(text);
  if (!parts) return render(line.text);
  const highlight = line.kind === "add" ? "bg-ready/25" : "bg-failed/25";
  return parts.map((part, index) =>
    <span key={index} className={part.changed ? highlight : undefined}>{render(part.text)}</span>
  );
}

function lineKey(line: DiffLine) {
  return `${line.kind}:${line.oldLineNo}:${line.newLineNo}`;
}

function hunkRows(hunk: DiffHunk, mode: Mode, hideWhitespace: boolean, maxRows: number): { rows: DisplayRow[]; truncated: number } {
  const rawTotal = mode === "split" ? countSplitRows(hunk.lines) : hunk.lines.length;
  const boundedLines = maxRows < rawTotal ? sliceHunkLines(hunk.lines, mode, maxRows) : hunk.lines;
  const sliced = boundedLines.length < hunk.lines.length ? { ...hunk, lines: boundedLines } : hunk;
  const anchors = new Map<string, number>();
  let nextNewLine = hunk.newStart > 0 ? hunk.newStart : 1;
  for (const line of sliced.lines) {
    const anchor = line.kind === "del" ? Math.max(1, nextNewLine) : line.newLineNo ?? nextNewLine;
    anchors.set(lineKey(line), anchor);
    if (line.kind !== "del") nextNewLine = anchor + 1;
  }

  function displayLine(line: DiffLine, parts?: WordDiffPart[]): DisplayLine {
    return { ...line, parts, anchor: anchors.get(lineKey(line)) ?? line.newLineNo ?? 1 };
  }

  const rows = mode === "split"
    ? buildSplitRows(sliced, { hideWhitespace }).map(({ left, right, leftParts, rightParts }) => ({
      left: left && displayLine(left, leftParts), right: right && displayLine(right, rightParts)
    }))
    : filterUnifiedLines(sliced, { hideWhitespace }).map((line) => ({ left: displayLine(line, line.parts) }));
  return { rows: rows.slice(0, maxRows), truncated: Math.max(0, rawTotal - rows.slice(0, maxRows).length) };
}

function countSplitRows(lines: DiffLine[]): number {
  let count = 0;
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.kind === "context") { count += 1; i += 1; continue; }
    let dels = 0;
    let adds = 0;
    while (i < lines.length && lines[i]!.kind === "del") { dels += 1; i += 1; }
    while (i < lines.length && lines[i]!.kind === "add") { adds += 1; i += 1; }
    count += Math.max(dels, adds);
  }
  return count;
}

function sliceHunkLines(lines: DiffLine[], mode: Mode, maxRows: number): DiffLine[] {
  if (maxRows <= 0) return [];
  if (mode === "unified") {
    let end = Math.min(lines.length, maxRows);
    // Keep a trailing del+add boundary paired so whitespace/word diff stays accurate on the last visible row.
    if (end > 0 && end < lines.length && lines[end - 1]!.kind === "del") {
      while (end < lines.length && lines[end]!.kind === "add" && end < maxRows + 16) end += 1;
    }
    return lines.slice(0, end);
  }
  const out: DiffLine[] = [];
  let rows = 0;
  for (let i = 0; i < lines.length && rows < maxRows; ) {
    if (lines[i]!.kind === "context") { out.push(lines[i]!); rows += 1; i += 1; continue; }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "del") dels.push(lines[i++]!);
    while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
    const take = maxRows - rows;
    out.push(...dels.slice(0, take), ...adds.slice(0, take));
    rows += Math.min(take, Math.max(dels.length, adds.length));
  }
  return out;
}

function rangeLines(lines: DisplayLine[], first: DisplayLine, last: DisplayLine) {
  const firstKey = lineKey(first);
  const lastKey = lineKey(last);
  const start = lines.findIndex((line) => lineKey(line) === firstKey);
  const end = lines.findIndex((line) => lineKey(line) === lastKey);
  if (start < 0 || end < 0) return [];
  return lines.slice(Math.min(start, end), Math.max(start, end) + 1);
}

function DiffRow({ line, side, selected, onSelect }: {
  line: DisplayLine | null;
  side?: "left" | "right";
  selected: Set<string>;
  onSelect: (line: DisplayLine, extend: boolean) => void;
}) {
  if (!line) return <div className="bg-secondary/40" />;
  const isSelected = selected.has(lineKey(line));
  const prefix = { add: "+", del: "-", context: " " }[line.kind];
  const background = {
    add: "border-l-2 border-l-ready/75 bg-ready/[0.08]",
    del: "border-l-2 border-l-failed/75 bg-failed/[0.08]",
    context: "border-l-2 border-l-transparent",
  }[line.kind];
  const gutter = "w-10 shrink-0 select-none pr-2 text-right tabular-nums text-muted-foreground";
  return (
    <button type="button" aria-pressed={isSelected} onClick={(event) => onSelect(line, event.shiftKey)}
      className={"flex min-w-0 w-full items-start text-left hover:bg-secondary " + background + (isSelected ? " ring-1 ring-inset ring-working" : "")}>
      {side !== "right" && <span className={gutter}>{line.oldLineNo}</span>}
      {side !== "left" && <span className={gutter}>{line.newLineNo}</span>}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">{prefix}{lineText(line, line.parts)}</span>
    </button>
  );
}

type LoadFile = DiffViewerProps["onLoadFileContents"];
type SelectionProps = {
  selection: ActiveSelection | null;
  onSelect: (selection: ActiveSelection) => void;
};
type FileBodyProps = SelectionProps & {
  file: DiffFile;
  mode: Mode;
  onLoadFileContents: LoadFile;
  hideWhitespace: boolean;
};
type RowSection = { rows: DisplayRow[]; header?: string; moreGap?: number };
const moreLinesClass = "w-full px-2 py-1 text-left text-working hover:bg-secondary disabled:opacity-50";

function FileBody({ file, mode, onLoadFileContents, hideWhitespace, expanded, selection, onSelect }: FileBodyProps & {
  expanded: boolean;
}) {
  const [contents, setContents] = useState<Contents | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [gapCounts, setGapCounts] = useState<Record<number, number>>({});
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_ROWS);
  const canExpand = useMemo(() => file.hunks.length > 0 && file.additions + file.deletions < 1000
    && !file.hunks.some((hunk) => hunk.lines.some((line) => isOversizedLine(line.text))), [file]);
  const { shown, lines, remaining } = useMemo(() => {
    if (!expanded) return { shown: [] as RowSection[], lines: [] as DisplayLine[], remaining: 0 };
    const shown: RowSection[] = [];
    const lines: DisplayLine[] = [];
    let budget = visibleLimit;
    let remaining = 0;

    function addGap(index: number) {
      if (!onLoadFileContents || !canExpand || error) return;
      const previous = file.hunks[index - 1];
      const next = file.hunks[index];
      const end = previous ? previous.newStart + Math.max(0, previous.newCount - 1) : 0;
      if (next && next.newStart - (next.newCount ? 1 : 0) <= end) return;
      if (!next && file.status === "D") return;

      const gap = contents && expandHunkGap(file, contents.oldContents, contents.newContents, index, gapCounts[index] ?? 0);
      const totalGap = gap?.lines.length ?? 0;
      const take = Math.min(budget, totalGap);
      const rows = gap?.lines.slice(0, take).map((line) => {
        const current = { ...line, anchor: line.newLineNo ?? 1 };
        return mode === "split" ? { left: current, right: current } : { left: current };
      }) ?? [];
      remaining += Math.max(0, totalGap - take);
      budget -= rows.length;
      if (budget > 0 || rows.length > 0 || !totalGap) {
        shown.push({ rows, moreGap: take === totalGap && (!gap || gap.remaining > 0) ? index : undefined });
      }
      for (const { left, right } of rows) {
        if (left && (!right || right.kind !== "context")) lines.push(left);
        if (right) lines.push(right);
      }
    }

    file.hunks.forEach((hunk, index) => {
      addGap(index);
      const { rows, truncated } = budget > 0
        ? hunkRows(hunk, mode, hideWhitespace, budget)
        : { rows: [] as DisplayRow[], truncated: mode === "split" ? countSplitRows(hunk.lines) : hunk.lines.length };
      remaining += truncated;
      budget -= rows.length;
      if (rows.length > 0 || budget > 0) shown.push({ header: hunk.header, rows });
      for (const { left, right } of rows) {
        if (left && (!right || right.kind !== "context")) lines.push(left);
        if (right) lines.push(right);
      }
    });
    addGap(file.hunks.length);
    return { shown, lines, remaining };
  }, [canExpand, contents, error, expanded, file, gapCounts, hideWhitespace, mode, onLoadFileContents, visibleLimit]);
  const active = selection?.comment.filePath === file.path ? selection : null;
  const selected = new Set(active ? rangeLines(lines, active.first, active.last).map(lineKey) : []);

  function select(line: DisplayLine, extend: boolean) {
    let first = extend && active ? active.first : line;
    const range = rangeLines(lines, first, line);
    if (!range.length) first = line;
    const selectedLines = range.length > 1 ? range : [line];
    let startLine = line.anchor;
    let endLine = line.anchor;
    let codeSnippet = "";
    for (const selectedLine of selectedLines) {
      startLine = Math.min(startLine, selectedLine.anchor);
      endLine = Math.max(endLine, selectedLine.anchor);
      if (codeSnippet.length < 4000) {
        if (codeSnippet) codeSnippet += "\n";
        codeSnippet += selectedLine.rawLine.slice(0, 4000 - codeSnippet.length);
      }
    }
    onSelect({ first, last: line, comment: { filePath: file.path, startLine, endLine, codeSnippet } });
  }

  async function load() {
    if (!onLoadFileContents || loading) return;
    setLoading(true);
    try {
      const data = await onLoadFileContents(file.path, file.oldPath);
      if (reproducesPatch(file, data.oldContents, data.newContents)) setContents(data);
      else setError("File changed since this diff was captured.");
    } catch {
      setError("Could not load surrounding lines for this file.");
    } finally {
      setLoading(false);
    }
  }

  if (!expanded) return null;
  if (file.binary) return <p className="p-3 text-muted-foreground">Binary file changed</p>;
  if (!file.hunks.length) return (
    <div className="space-y-1 break-all bg-sidebar p-3 font-mono text-muted-foreground">
      {file.status === "R" && <p>Renamed from {file.oldPath} to {file.path}</p>}
      {file.metadata.map((line) => <p key={line}>{line}</p>)}
      {file.status !== "R" && !file.metadata.length && <p>File changed</p>}
    </div>
  );
  const nextBatch = Math.min(INITIAL_VISIBLE_ROWS, remaining);
  return (
    <div className="bg-sidebar font-mono leading-5">
      {error && <p role="note" className="p-2 text-attention">{error}</p>}
      <div className="min-w-0">
        {shown.map(({ rows, header, moreGap }, index) => (
          <Fragment key={index}>
            {header && <div className="break-all bg-secondary px-2 py-1 text-working">{header}</div>}
            {rows.map(({ left, right }, rowIndex) => right !== undefined ? (
              <div key={rowIndex} className="grid grid-cols-2 divide-x divide-border">
                <DiffRow line={left} side="left" selected={selected} onSelect={select} />
                <DiffRow line={right} side="right" selected={selected} onSelect={select} />
              </div>
            ) : <DiffRow key={rowIndex} line={left} selected={selected} onSelect={select} />)}
            {moreGap !== undefined && (
              <button type="button" disabled={loading} className={moreLinesClass} onClick={() => {
                setGapCounts((counts) => ({ ...counts, [moreGap]: (counts[moreGap] ?? 0) + 20 }));
                if (!contents) void load();
              }}>
                Show 20 more lines
              </button>
            )}
          </Fragment>
        ))}
        {nextBatch > 0 && (
          <button type="button" className={moreLinesClass} onClick={() => setVisibleLimit(visibleLimit + nextBatch)}>
            Show {nextBatch} more lines
          </button>
        )}
      </div>
    </div>
  );
}

function FileCard({ file, eager, hidden, collapsed, viewed, fold, setViewed, ...props }: FileBodyProps & {
  eager: boolean;
  hidden: boolean;
  collapsed: boolean;
  viewed: boolean;
  fold: (key: string, collapsed: boolean) => void;
  setViewed: (key: string, viewed: boolean) => void;
}) {
  const card = useRef<HTMLElement>(null);
  const [near, setNear] = useState(eager);
  const expanded = !collapsed && !hidden;
  const [keepRows, setKeepRows] = useState(expanded);
  const reason = autoCollapsedReason(file);
  useEffect(() => {
    if (near || eager || !card.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setNear(true);
    }, { rootMargin: "600px" });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [near, eager]);

  useEffect(() => {
    if (expanded || hidden) {
      setKeepRows(expanded);
      return;
    }
    // Keep the rendered rows through the disclosure's fade on collapse.
    const timer = setTimeout(() => setKeepRows(false), 120);
    return () => clearTimeout(timer);
  }, [expanded, hidden]);

  return (
    <article hidden={hidden} ref={card} data-file={file.key} className="rounded-md border border-border">
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-border bg-card px-2 py-1">
        <Status status={file.status} />
        <span className="min-w-0 flex-1 break-all font-mono" title={file.path}>{file.path}</span>
        <Counts additions={file.additions} deletions={file.deletions} />
        <CopyPath path={file.path} />
        <label className="flex cursor-pointer items-center gap-1">
          <input type="checkbox" checked={viewed} onChange={(event) => setViewed(file.key, event.target.checked)} />
          Viewed
        </label>
      </header>
      {collapsed && (
        <div className="flex items-center justify-between gap-2 px-2 py-1 text-muted-foreground">
          {reason && <span>{reason === "generated" ? "Generated file" : "Large file"}</span>}
          <Button size="sm" variant="outline" type="button" className="ml-auto" onClick={() => fold(file.key, false)}>Show diff</Button>
        </div>
      )}
      {(eager || near) && (
        <div className="q-disclosure-content" data-open={expanded} inert={!expanded}>
          <FileBody {...props} file={file} expanded={expanded || (!hidden && keepRows)} />
        </div>
      )}
    </article>
  );
}

function FileTree({ files, visible, open }: { files: ParsedDiffFile[]; visible: boolean; open: (key: string) => void }) {
  return (
    <nav aria-label="Changed files" data-open={visible} inert={!visible}
      className="q-disclosure-content w-2/5 max-w-60 shrink-0 overflow-auto border-r border-border bg-card p-2">
      {groupFilesByDir(files).map(({ dir, files }) => (
        <div key={dir} className="mb-2">
          <div className="break-all px-1 py-1 text-muted-foreground">{dir || "/"}</div>
          {files.map((file) => (
            <button type="button" key={file.key} title={file.path} onClick={() => open(file.key)}
              className="q-press flex w-full items-center gap-1 rounded px-1 py-1 text-left hover:bg-secondary">
              <Status status={file.status} />
              <span className="min-w-0 flex-1 truncate">{file.path.split("/").at(-1)}</span>
              <Counts additions={file.additions} deletions={file.deletions} />
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}

function Summary({ files }: { files: ParsedDiffFile[] }) {
  const totals = files.reduce((sum, file) => ({
    additions: sum.additions + file.additions,
    deletions: sum.deletions + file.deletions
  }), { additions: 0, deletions: 0 });
  return <>
    <span className="font-medium">
      <span>{files.length} {files.length === 1 ? "file" : "files"} changed</span>{" "}· <Counts {...totals} />
    </span>
    {Object.entries(summarizeChangedFiles(files)).map(([kind, counts]) =>
      counts.additions + counts.deletions > 0 && (
        <span key={kind} className="rounded-full bg-secondary px-2 py-1 capitalize">
          {kind} <Counts {...counts} />
        </span>
      )
    )}
  </>;
}

function DiffFiles({ files, selection, onSelect, onLoadFileContents, revision }: SelectionProps & {
  files: DiffFile[];
  onLoadFileContents: LoadFile;
  revision: number;
}) {
  const [mode, setMode] = useState(initialMode);
  const [tree, setTree] = useState(false);
  const [hideTests, setHideTests] = useState(false);
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [folds, setFolds] = useState<{ files: ParsedDiffFile[]; collapsed: ReadonlySet<string> }>(() => ({
    files, collapsed: defaultCollapsedKeys(files)
  }));
  const [{ revision: viewedRevision, keys: viewedKeys }, setViewedState] = useState(() => ({
    revision, keys: new Set<string>()
  }));
  const list = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => hideTests ? files.filter((file) => !isTestChangedFile(file.path)) : files,
    [files, hideTests]);
  const keys = visible.map((file) => file.key);
  const visibleKeys = new Set(keys);
  const eagerKeys = new Set(keys.slice(0, 5));
  const allCollapsed = areAllDiffFilesCollapsed(keys, folds.collapsed);

  if (folds.files !== files) {
    const known = new Set(folds.files.map((file) => file.key));
    setFolds({ files, collapsed: withNewFilesFolded(folds.collapsed, known, defaultCollapsedKeys(files)) });
  }
  if (viewedRevision !== revision) setViewedState({ revision, keys: new Set() });

  function changeMode(next: Mode) {
    setMode(next);
    try {
      localStorage.setItem(modeKey, next);
    } catch {
      // Storage can be disabled. Keep the current view for this session.
    }
  }

  function fold(key: string, collapsed: boolean) {
    setFolds((current) => {
      const keys = new Set(current.collapsed);
      if (collapsed) keys.add(key);
      else keys.delete(key);
      return { files, collapsed: keys };
    });
  }

  function markViewed(key: string, viewed: boolean) {
    setViewedState((current) => {
      const keys = new Set(current.keys);
      if (viewed) keys.add(key);
      else keys.delete(key);
      return { revision, keys };
    });
    fold(key, viewed);
  }

  function open(key: string) {
    fold(key, false);
    requestAnimationFrame(() => {
      const card = Array.from(list.current?.children ?? []).find((item) => item.getAttribute("data-file") === key);
      card?.scrollIntoView({ block: "start" });
    });
  }

  return <>
    <div className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1">
      <Button size="sm" variant="ghost" type="button" aria-expanded={tree} onClick={() => setTree(!tree)}>
        {tree ? "Hide tree" : "Files"}
      </Button>
      {(["unified", "split"] as const).map((value) => (
        <Button key={value} size="sm" type="button" aria-pressed={mode === value}
          variant={mode === value ? "secondary" : "ghost"} onClick={() => changeMode(value)}>
          {value === "unified" ? "Unified" : "Split"}
        </Button>
      ))}
      <Button size="sm" variant="ghost" type="button" aria-pressed={hideTests} onClick={() => setHideTests(!hideTests)}>
        Hide tests
      </Button>
      <Button size="sm" variant="ghost" type="button" aria-pressed={hideWhitespace} onClick={() => setHideWhitespace(!hideWhitespace)}>
        Hide whitespace
      </Button>
      <Button size="sm" variant="ghost" type="button" disabled={!keys.length}
        onClick={() => setFolds({ files, collapsed: toggleAllDiffFiles(keys, folds.collapsed) })}>
        {allCollapsed ? "Expand all" : "Collapse all"}
      </Button>
    </div>
    <div className="flex min-h-0 flex-1">
      <FileTree files={visible} visible={tree} open={open} />
      <div ref={list} className="min-w-0 flex-1 space-y-2 overflow-auto p-2" aria-label="Read-only unified diff">
        {files.map((file) => (
          <FileCard key={revision + ":" + file.key} file={file} hidden={!visibleKeys.has(file.key)} eager={eagerKeys.has(file.key)}
            collapsed={folds.collapsed.has(file.key)} viewed={viewedKeys.has(file.key)} fold={fold} setViewed={markViewed}
            mode={mode} selection={selection}
            onSelect={onSelect} hideWhitespace={hideWhitespace} onLoadFileContents={onLoadFileContents} />
        ))}
        {!visible.length && <p className="p-2 text-muted-foreground">All changed files are hidden.</p>}
      </div>
    </div>
  </>;
}

export function DiffViewer({
  diff,
  loading,
  loadError,
  onRetry,
  canOpenWorktree,
  terminalOpen,
  comments,
  canComment,
  submittingComment,
  onLoadFileContents,
  onOpenVsCode,
  onToggleTerminal,
  onCreateComment,
  onResolveComment,
  onFixComment
}: DiffViewerProps) {
  const files = useMemo(() => parseFiles(diff), [diff]);
  // A new patch invalidates cached file contents, even when the paths are unchanged.
  const [snapshot, setSnapshot] = useState({ diff, revision: 0 });
  const [selection, setSelection] = useState<ActiveSelection | null>(null);
  const [draftSelection, setDraftSelection] = useState<Selection | null>(null);
  const [body, setBody] = useState("");

  if (snapshot.diff !== diff) {
    setSnapshot({ diff, revision: snapshot.revision + 1 });
    setSelection(null);
    closeComment();
  }

  function select(next: ActiveSelection) {
    const { filePath, startLine, endLine } = next.comment;
    if (!SafeRelPathSchema.safeParse(filePath).success
      || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return;
    setSelection(next);
  }

  function closeComment() {
    setDraftSelection(null);
    setBody("");
  }

  async function submitComment(triggerFix: boolean) {
    if (!canComment || !draftSelection || !body.trim() || submittingComment) return;
    try {
      await onCreateComment({ ...draftSelection, body: body.trim(), triggerFix });
      closeComment();
    } catch {
      // App reports the error; keep the draft for retry.
    }
  }

  const commentSelection = draftSelection ?? selection?.comment;

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-background text-xs text-foreground">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        {!loadError && (loading ? <span className="text-muted-foreground">Loading changes...</span> : <Summary files={files} />)}
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" type="button" disabled={!canOpenWorktree} onClick={onOpenVsCode}>
            Open in VS Code
          </Button>
          <Hint label="Show or hide the terminal" shortcut={keys("J")}>
            <Button size="sm" variant="outline" type="button" disabled={!canOpenWorktree} onClick={onToggleTerminal}>
              {terminalOpen ? "Hide terminal" : "Terminal"}
            </Button>
          </Hint>
        </div>
      </div>
      {loadError && (
        <div className="flex flex-col items-start gap-2 overflow-auto p-3">
          <p role="alert" className="break-words text-failed">{loadError}</p>
          <Button size="sm" variant="outline" type="button" onClick={onRetry}>Retry</Button>
        </div>
      )}
      {!loadError && loading && !diff && <SkeletonLines label="Loading changes" className="p-3" />}
      {!loadError && !loading && !diff && <p className="p-3 text-xs text-muted-foreground">No changes yet. Lines the agent adds or removes appear here.</p>}
      {!loadError && diff && (
        <DiffFiles files={files} revision={snapshot.revision} selection={selection} onSelect={select}
          onLoadFileContents={onLoadFileContents} />
      )}
      {!loadError && canComment && commentSelection && (
        <div className="shrink-0 border-t border-border bg-card px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 break-all text-foreground">
              Comment on {commentSelection.filePath}:L{commentSelection.startLine}-L{commentSelection.endLine}
            </span>
            {!draftSelection && (
              <Button size="sm" variant="outline" type="button" disabled={submittingComment} onClick={() => setDraftSelection(commentSelection)} className="shrink-0">
                Add comment
              </Button>
            )}
          </div>
          {draftSelection && (
            <div data-unsaved={body.trim() ? true : undefined} className="mt-2 flex flex-col gap-2">
              <textarea aria-label="Diff comment" placeholder="Describe the requested change..." rows={3} maxLength={4000}
                value={body} disabled={submittingComment} onChange={(event) => setBody(event.target.value)}
                className={field} />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" type="button" disabled={submittingComment || !body.trim()} onClick={() => void submitComment(true)}>
                  Ask agent to fix
                </Button>
                <Button size="sm" variant="outline" type="button" disabled={submittingComment || !body.trim()} onClick={() => void submitComment(false)}>
                  Save note
                </Button>
                <Button size="sm" variant="ghost" type="button" disabled={submittingComment} onClick={closeComment}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {comments.length > 0 && (
        <div aria-label="Diff comments" className="max-h-[35%] shrink-0 overflow-auto border-t border-border text-xs">
          {comments.map((comment) => (
            <div key={comment.id} className="border-b border-border px-3 py-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all font-mono text-foreground">
                  {comment.filePath}:L{comment.startLine}-L{comment.endLine}
                </span>
                <span className={`rounded-md border px-1.5 py-0.5 ${commentStatusClasses[comment.status]}`}>{comment.status}</span>
                {/* A fetched comment waits for the user to read it and ask. */}
                {comment.externalId && comment.status !== "resolved" && canComment && (
                  <Button size="sm" type="button" disabled={submittingComment} onClick={() => void onFixComment(comment.id)}>
                    Ask agent to fix
                  </Button>
                )}
                {comment.status !== "resolved" && (
                  <Button size="sm" variant="outline" type="button" disabled={submittingComment} onClick={() => void onResolveComment(comment.id)}>
                    Mark resolved
                  </Button>
                )}
              </div>
              {comment.externalId && <p className="mt-1 text-muted-foreground">From {comment.author} on GitHub
                {!WRITERS.has(comment.authorAssociation ?? "") && " (not an owner, member or collaborator)"}
              </p>}
              <p className="mt-1 whitespace-pre-wrap break-words text-foreground">{comment.body}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
