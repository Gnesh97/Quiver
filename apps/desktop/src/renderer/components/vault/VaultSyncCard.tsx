import type { VaultSyncRecord } from "@acp/shared";
import { BookMarked, Check, RefreshCw, RotateCcw, X } from "lucide-react";
import { StatusDot } from "@/components/shell/StatusDot";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { canUndoVaultSync, vaultSyncStatusLabel } from "@/lib/vault";

export interface VaultSyncCardProps {
  vaultSubpath: string;
  sync: VaultSyncRecord | null;
  previousUndoable?: VaultSyncRecord | null;
  canPropose?: boolean;
  canApply?: boolean;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onClearError: () => void;
  onPropose: () => Promise<boolean>;
  onApply: (syncId: string) => Promise<boolean>;
  onDiscard: (syncId: string) => Promise<boolean>;
  onUndo: (syncId: string) => Promise<boolean>;
}

const btnClass = "transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.97]";

export function VaultSyncCard({
  vaultSubpath, sync, previousUndoable = null, canPropose = true, canApply = true,
  busy, disabled, error, onClearError, onPropose, onApply, onDiscard, onUndo
}: VaultSyncCardProps) {
  const status = sync?.status;
  const badge = status ? vaultSyncStatusLabel(status) : null;
  const inFlight = status === "running" || status === "applying" || status === "undoing";
  const controlsDisabled = busy || disabled || inFlight;
  const shownError = error ?? sync?.error;
  const targetSubpath = sync && (
    status === "pending_review" || status === "applying" || status === "applied" ||
    status === "undoing" || status === "undone"
  ) ? sync.vaultSubpath : vaultSubpath;

  function propose() {
    onClearError();
    void onPropose();
  }

  return (
    <section role="region" aria-label="Vault notes" className="min-w-0 rounded-lg border bg-card/60 px-3 py-2.5 text-xs [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 basis-32 items-center gap-1.5">
          <BookMarked className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 className="shrink-0 font-medium text-foreground">Vault notes</h3>
          <span className="min-w-0 truncate font-mono text-[11px] text-subtle-foreground" title={targetSubpath}>{targetSubpath}</span>
        </div>
        {badge && (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <StatusDot tone={badge.tone === "neutral" ? "idle" : badge.tone} label={badge.label} />
            {badge.label}
          </span>
        )}
        {!inFlight && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
            {(!sync || status === "undone" || status === "discarded" || status === "failed") && (
              <Button type="button" size="xs" variant="outline" disabled={controlsDisabled || !canPropose} className={btnClass} onClick={propose}>
                <RefreshCw className="size-3" aria-hidden="true" />
                {status === "failed" ? "Try again" : "Update notes"}
              </Button>
            )}
            {sync?.status === "pending_review" && (
              <>
                <Button type="button" size="xs" disabled={controlsDisabled || !canApply} className={btnClass} onClick={() => {
                  onClearError();
                  void onApply(sync.id);
                }}>
                  <Check className="size-3" aria-hidden="true" />
                  Apply
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={controlsDisabled} className={btnClass} onClick={() => {
                  onClearError();
                  void onDiscard(sync.id);
                }}>
                  <X className="size-3" aria-hidden="true" />
                  Discard
                </Button>
              </>
            )}
            {sync?.status === "applied" && (
              <>
                {canUndoVaultSync(sync) && (
                  <Button type="button" size="xs" variant="outline" disabled={controlsDisabled} className={btnClass} onClick={() => {
                    onClearError();
                    void onUndo(sync.id);
                  }}>
                    <RotateCcw className="size-3" aria-hidden="true" />
                    Undo
                  </Button>
                )}
                <Button type="button" size="xs" variant="ghost" disabled={controlsDisabled || !canPropose} className={btnClass} onClick={propose}>
                  Update notes
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {shownError && <p role="alert" className="mt-2 rounded-md border border-destructive/40 px-2.5 py-1.5 text-xs text-failed [overflow-wrap:anywhere]">{shownError}</p>}
      {sync?.summary && <p className="mt-1.5 text-muted-foreground">{sync.summary}</p>}

      {sync?.status === "pending_review" && (
        sync.edits.length === 0 ? (
          <p className="mt-1.5 text-muted-foreground">No note changes suggested.</p>
        ) : (
          <ul className="mt-2 flex flex-col divide-y border-t pt-1">
            {sync.edits.map((edit) => (
              <li key={edit.relPath}>
                <details className="py-1.5">
                  <summary className="flex cursor-pointer flex-wrap items-center gap-1.5 text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                    <span className={cn("rounded-sm px-1.5 py-0.5 text-[11px] font-medium", edit.action === "create" ? "bg-ready/15 text-ready" : "bg-secondary text-foreground")}>
                      {edit.action === "create" ? "Create" : "Update"}
                    </span>
                    <span className="min-w-0 truncate font-mono text-[11px]" title={edit.relPath}>{edit.relPath}</span>
                    <span className="text-muted-foreground">{edit.summary}</span>
                  </summary>
                  <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 font-mono text-[11px] text-foreground">{edit.content}</pre>
                </details>
              </li>
            ))}
          </ul>
        )
      )}

      {sync?.status === "applied" && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
          <span className="tabular-nums">{sync.edits.length} {sync.edits.length === 1 ? "note updated" : "notes updated"}</span>
          {sync.commitSha && <span className="font-mono text-[11px]">Commit {sync.commitSha.slice(0, 7)}</span>}
        </div>
      )}
      {(sync?.status === "applied" || sync?.status === "undone") && sync.undoNotice && (
        <p className="mt-1.5 text-muted-foreground">{sync.undoNotice}</p>
      )}
      {previousUndoable && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-muted-foreground">
          <span className="min-w-0 truncate">
            Earlier update in <span className="font-mono text-[11px]">{previousUndoable.vaultSubpath}</span>
          </span>
          <Button type="button" size="xs" variant="ghost" disabled={controlsDisabled} className={btnClass} onClick={() => {
            onClearError();
            void onUndo(previousUndoable.id);
          }}>
            <RotateCcw className="size-3" aria-hidden="true" />
            Undo earlier
          </Button>
        </div>
      )}
    </section>
  );
}
