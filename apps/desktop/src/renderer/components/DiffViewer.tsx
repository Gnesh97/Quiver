import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { CreateDiffCommentInput, DiffComment } from "@acp/shared";
import { WRITERS } from "@acp/shared";
import { changedFiles, parseDiffSelection, type DiffSelection } from "../lib/diff-parse";
import { Button } from "@/components/ui/button";
import { field } from "@/lib/field";
import { Hint, keys } from "@/components/Hint";
import { SkeletonLines } from "@/components/ui/skeleton";

export interface DiffViewerProps {
  diff: string;
  loading: boolean;
  canOpenWorktree: boolean;
  terminalOpen: boolean;
  comments: DiffComment[];
  canComment: boolean;
  submittingComment: boolean;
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
  loading,
  canOpenWorktree,
  terminalOpen,
  comments,
  canComment,
  submittingComment,
  onOpenVsCode,
  onToggleTerminal,
  onCreateComment,
  onResolveComment,
  onFixComment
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
          "&": { backgroundColor: "var(--sidebar)", color: "var(--muted-foreground)", height: "100%" },
          ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono)", fontSize: "12px", lineHeight: "1.6" },
          ".cm-content": { padding: "8px 0" },
          ".cm-line": { padding: "0 12px" },
          ".cm-diff-add": { backgroundColor: "color-mix(in srgb, var(--ready) 14%, transparent)", color: "var(--foreground)" },
          ".cm-diff-remove": { backgroundColor: "color-mix(in srgb, var(--failed) 14%, transparent)", color: "var(--foreground)" },
          ".cm-diff-hunk": { color: "var(--working)" },
          ".cm-diff-file": { color: "var(--foreground)", fontWeight: "600" }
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
  const fileCount = changedFiles(diff).length;

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-background">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="text-xs font-medium text-muted-foreground">{loading ? "Loading changes..." : fileCount === 1 ? "1 file changed" : `${fileCount} files changed`}</span>
        <div className="flex gap-2">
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
      {loading && !diff && <SkeletonLines label="Loading changes" className="p-3" />}
      {!loading && !diff && <p className="p-3 text-xs text-muted-foreground">No changes yet. Lines the agent adds or removes appear here.</p>}
      <div ref={hostRef} className={diff ? "min-h-0 flex-1 overflow-hidden" : "hidden"} aria-label="Read-only unified diff" />
      {canComment && commentSelection && (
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
