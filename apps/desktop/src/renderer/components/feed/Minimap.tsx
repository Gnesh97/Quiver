import type { RefObject } from "react";
import type { ChatMessage } from "@acp/shared";
import { cn } from "@/lib/utils";
import { minimapItems } from "@/lib/minimap";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface MinimapProps {
  messages: ChatMessage[];
  feedRef: RefObject<HTMLDivElement | null>;
  hidden?: boolean;
}

export function Minimap({ messages, feedRef, hidden }: MinimapProps) {
  if (hidden) return null;
  const items = minimapItems(messages);
  if (items.length < 6) return null;

  function jumpToMessage(id: string) {
    const index = messages.findIndex((message) => message.id === id);
    const column = feedRef.current?.firstElementChild;
    const still = document.querySelector('[data-reduce-motion="true"]') || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    column?.children[index]?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
  }

  return (
    <TooltipProvider delayDuration={0}>
      <nav
        aria-label="Conversation minimap"
        className="q-scroll absolute right-3 top-1/2 z-10 hidden max-h-[70%] -translate-y-1/2 flex-col overflow-y-auto rounded-full border border-white/[0.08] bg-card/80 px-1 py-2 opacity-60 transition-opacity duration-200 hover:opacity-100 focus-within:opacity-100 @[821px]:flex"
      >
        {items.map(({ id, label, task }, at) => (
          <Tooltip key={id}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={label}
                onClick={() => jumpToMessage(id)}
                className="group flex h-4 w-5 shrink-0 items-center justify-end focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className={cn("h-0.5 rounded-full transition-all duration-150 group-hover:h-1 group-hover:w-5 group-focus-visible:w-5",
                  task ? "w-4 bg-working" : "w-2.5 bg-muted-foreground/60 group-hover:bg-foreground")} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="left" sideOffset={10} className="flex-col items-start gap-0.5">
              <span className="font-semibold">{task ? "Task started" : "You"} · {at + 1}/{items.length}</span>
              <span className="line-clamp-3 break-words">{label}</span>
            </TooltipContent>
          </Tooltip>
        ))}
      </nav>
    </TooltipProvider>
  );
}
