import type { Tone } from "@/lib/copy";
import { cn } from "@/lib/utils";

const TONE: Record<Tone, string> = {
  working: "bg-working motion-safe:animate-pulse",
  attention: "bg-attention",
  ready: "bg-ready",
  failed: "bg-failed",
  idle: "bg-subtle-foreground"
};

/** The label is the accessible name and the tooltip, so the state is never told by color alone. */
export function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return <span role="img" aria-label={label} title={label} className={cn("size-1.5 shrink-0 rounded-full", TONE[tone])} />;
}
