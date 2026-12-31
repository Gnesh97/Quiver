import { FileText, X } from "lucide-react";
import { isImageRef, previewFor, refName } from "@/lib/attachments";

/** The files that go with a message. With onRemove they can still be taken off. */
export function AttachmentCards({ workspaceId, refs, onRemove }: { workspaceId: string; refs: readonly string[]; onRemove?: (ref: string) => void }) {
  if (!refs.length) return null;
  return (
    <ul aria-label="Attachments" className="flex flex-wrap gap-2">
      {refs.map((ref) => {
        const name = refName(ref);
        const preview = previewFor(workspaceId, ref);
        return (
          <li key={ref} title={name}
            className="relative flex h-14 max-w-56 items-center gap-2 rounded-lg border border-white/[0.10] bg-card p-1.5 motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200">
            {preview
              ? <img src={preview} alt="" className="size-11 shrink-0 rounded-md object-cover" />
              : <span className="grid size-11 shrink-0 place-items-center rounded-md bg-background text-muted-foreground">
                  <FileText aria-hidden="true" className="size-5" />
                </span>}
            <span className="min-w-0 pr-1">
              <span className="block truncate text-xs font-medium">{name}</span>
              <span className="block text-[11px] text-subtle-foreground">{isImageRef(ref) ? "Image" : "File"}</span>
            </span>
            {onRemove && (
              <button type="button" aria-label={`Remove ${name}`} onClick={() => onRemove(ref)}
                className="q-press grid size-5 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                <X aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
