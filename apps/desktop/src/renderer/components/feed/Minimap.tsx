import type { RefObject } from "react";
import type { ChatMessage } from "@acp/shared";
import { minimapItems } from "@/lib/minimap";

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
    column?.children[index]?.scrollIntoView({ block: "start" });
  }

  return (
    <nav
      aria-label="Conversation minimap"
      className="absolute right-1 top-16 bottom-2 z-10 hidden flex-col overflow-y-auto @[821px]:flex"
    >
      {items.map(({ id, label, task }) => (
        <button
          key={id}
          type="button"
          aria-label={label || "User message"}
          title={label}
          onClick={() => jumpToMessage(id)}
          className="flex h-4 w-6 shrink-0 items-center justify-end hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className={task ? "h-0.5 w-5 bg-working" : "h-0.5 w-3 bg-muted-foreground/60"} />
        </button>
      ))}
    </nav>
  );
}
