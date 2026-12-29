import { Loader2 } from "lucide-react";
import type { Tone } from "@/lib/copy";
import { cn } from "@/lib/utils";

const TONE: Record<Exclude<Tone, "working">, string> = {
  attention: "bg-attention",
  ready: "bg-ready",
  failed: "bg-failed",
  idle: "bg-subtle-foreground"
};

/** The label is the accessible name and the tooltip, so the state is never told by color alone. */
export function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  if (tone === "working") {
    return (
      <span role="img" aria-label={label} title={label} className="inline-flex size-3 shrink-0 items-center justify-center">
        <Loader2 aria-hidden="true" className="size-3 text-working motion-safe:animate-spin" />
      </span>
    );
  }
  return <span role="img" aria-label={label} title={label} className={cn("size-1.5 shrink-0 rounded-full", TONE[tone])} />;
}
