import type { ReactNode } from "react";

export function IgorStatusCard({ companion, status }: { companion: ReactNode; status: string }) {
  return (
    <section aria-label="Igor status" className="flex w-full items-center gap-2 rounded-lg border border-white/[0.08] bg-surface px-2 py-2">
      {companion}
      <div className="min-w-0">
        <h3 className="text-sm font-medium">Igor</h3>
        <p aria-live="polite" className="text-xs text-muted-foreground">{status}</p>
      </div>
    </section>
  );
}
