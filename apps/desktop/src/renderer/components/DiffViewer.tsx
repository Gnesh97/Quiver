import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { CreateDiffCommentInput, DiffComment } from "@acp/shared";
import { parseDiffSelection, type DiffSelection } from "../lib/diff-parse";

export interface DiffViewerProps {
  diff: string;
  canOpenWorktree: boolean;
  terminalOpen: boolean;
  comments: DiffComment[];
  canComment: boolean;
  submittingComment: boolean;
  onOpenVsCode: () => void;
  onToggleTerminal: () => void;
  onCreateComment: (input: CreateDiffCommentInput) => Promise<void>;
  onResolveComment: (commentId: string) => Promise<void>;
}

const commentStatusClasses: Record<DiffComment["status"], string> = {
  open: "border-amber-700 bg-amber-950 text-amber-200",
  addressed: "border-cyan-700 bg-cyan-950 text-cyan-200",
  resolved: "border-emerald-700 bg-emerald-950 text-emerald-200"
};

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
  comments,
  canComment,
  submittingComment,
  onOpenVsCode,
  onToggleTerminal,
  onCreateComment,
  onResolveComment
}: DiffViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const diffRef = useRef(diff);
  diffRef.current = diff;
  const [selection, setSelection] = useState<DiffSelection | null>(null);
  const [draftSelection, setDraftSelection] = useState<DiffSelection | null>(null);
  const [body, setBody] = useState("");

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: diff,
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0" }),
        EditorView.lineWrapping,
        diffLines,
        EditorView.updateListener.of((update) => {
          if (!update.selectionSet && !update.docChanged) return;
          const range = update.state.selection.main;
          const fromDocLine = update.state.doc.lineAt(range.from).number;
          const toDocLine = update.state.doc.lineAt(range.to).number;
          setSelection(parseDiffSelection(diffRef.current, fromDocLine, toDocLine));
        }),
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
    setDraftSelection(null);
    setBody("");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: diff }, selection: { anchor: 0 } });
  }, [diff]);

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

  const commentSelection = draftSelection ?? selection;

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
      {canComment && commentSelection && (
        <div className="shrink-0 border-t border-zinc-800 bg-zinc-900 px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 break-all text-zinc-300">
              Comment on {commentSelection.filePath}:L{commentSelection.startLine}-L{commentSelection.endLine}
            </span>
            {!draftSelection && (
              <button type="button" disabled={submittingComment} onClick={() => setDraftSelection(commentSelection)}
                className="shrink-0 rounded border border-zinc-700 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40">
                Add Comment
              </button>
            )}
          </div>
          {draftSelection && (
            <div className="mt-2 flex flex-col gap-2">
              <textarea aria-label="Diff comment" placeholder="Describe the requested change..." rows={3} maxLength={4000}
                value={body} disabled={submittingComment} onChange={(event) => setBody(event.target.value)}
                className="w-full resize-y rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200" />
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={submittingComment || !body.trim()} onClick={() => void submitComment(true)}
                  className="rounded bg-emerald-600 px-2 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-40">
                  Fix with Agent
                </button>
                <button type="button" disabled={submittingComment || !body.trim()} onClick={() => void submitComment(false)}
                  className="rounded border border-zinc-700 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40">
                  Save Only
                </button>
                <button type="button" disabled={submittingComment} onClick={closeComment}
                  className="rounded px-2 py-1 text-zinc-400 hover:text-zinc-200 disabled:opacity-40">
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {comments.length > 0 && (
        <div aria-label="Diff comments" className="max-h-[35%] shrink-0 overflow-auto border-t border-zinc-800 text-xs">
          {comments.map((comment) => (
            <div key={comment.id} className="border-b border-zinc-800 px-3 py-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all font-mono text-zinc-300">
                  {comment.filePath}:L{comment.startLine}-L{comment.endLine}
                </span>
                <span className={`rounded border px-1.5 py-0.5 ${commentStatusClasses[comment.status]}`}>{comment.status}</span>
                {comment.status !== "resolved" && (
                  <button type="button" disabled={submittingComment} onClick={() => void onResolveComment(comment.id)}
                    className="rounded border border-zinc-700 px-2 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40">
                    Resolve
                  </button>
                )}
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-zinc-300">{comment.body}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
