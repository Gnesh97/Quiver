import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** A shortcut as this system writes it. */
export function keys(letter: string): string {
  return window.acpBridge.platform === "darwin" ? `⌘${letter}` : `Ctrl+${letter}`;
}

/** Shows what a button does and the key that does the same. */
export function Hint({ label, shortcut, children }: { label: string; shortcut: string; children: ReactElement }) {
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent side="bottom">{label}<kbd data-slot="kbd" className="font-sans opacity-70">{shortcut}</kbd></TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
