import { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

export interface DiffViewerProps {
  diff: string;
  canOpenWorktree: boolean;
  terminalOpen: boolean;
  onOpenVsCode: () => void;
  onToggleTerminal: () => void;
}

const diffLines = ViewPlugin.fromClass(
  class {
    decorations;

    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = this.build(update.view);
    }

    private build(view: EditorView) {
      const ranges = [];
      for (let lineNo = 1; lineNo <= view.state.doc.lines; lineNo += 1) {
        const line = view.state.doc.line(lineNo);
        const text = line.text;
        const className = text.startsWith("+") && !text.startsWith("+++")
          ? "cm-diff-add"
          : text.startsWith("-") && !text.startsWith("---")
            ? "cm-diff-remove"
            : text.startsWith("@@")
              ? "cm-diff-hunk"
              : text.startsWith("diff --git") || text.startsWith("+++") || text.startsWith("---")
                ? "cm-diff-file"
                : undefined;
        if (className) ranges.push(Decoration.line({ attributes: { class: className } }).range(line.from));
      }
      return Decoration.set(ranges);
    }
  }, { decorations: (value) => value.decorations });

export function DiffViewer({
  diff,
  canOpenWorktree,
  terminalOpen,
  onOpenVsCode,
  onToggleTerminal
}: DiffViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: diff,
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        diffLines,
        EditorView.theme({
          "&": { backgroundColor: "#09090b", color: "#d4d4d8", height: "100%" },
          ".cm-scroller": { overflow: "auto", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "12px" },
          ".cm-content": { padding: "12px 0" },
          ".cm-line": { padding: "0 12px" },
          ".cm-diff-add": { backgroundColor: "rgba(16,185,129,.14)", color: "#a7f3d0" },
          ".cm-diff-remove": { backgroundColor: "rgba(244,63,94,.14)", color: "#fecdd3" },
          ".cm-diff-hunk": { backgroundColor: "rgba(59,130,246,.14)", color: "#bfdbfe" },
          ".cm-diff-file": { backgroundColor: "rgba(168,85,247,.16)", color: "#e9d5ff" }
        })
      ]
    });
    viewRef.current = new EditorView({ state, parent: hostRef.current });
    return () => {
      viewRef.current?.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === diff) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: diff } });
  }, [diff]);

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
        <span className="text-xs font-medium text-zinc-400">Git diff</span>
        <div className="flex gap-2">
          <button className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 disabled:opacity-40" disabled={!canOpenWorktree} onClick={onOpenVsCode}>
            Open in VS Code
          </button>
          <button className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300 disabled:opacity-40" disabled={!canOpenWorktree} onClick={onToggleTerminal}>
            {terminalOpen ? "Hide Terminal" : "Terminal"}
          </button>
        </div>
      </div>
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" aria-label="Read-only unified diff" />
    </section>
  );
}
