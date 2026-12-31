import type { ChatMessage } from "@acp/shared";
import { splitDraft } from "./attachments";

export function minimapItems(messages: ChatMessage[]): { id: string; label: string; task: boolean }[] {
  return messages.flatMap(({ id, role, content, linkedTaskIds }): { id: string; label: string; task: boolean }[] => {
    const task = role === "assistant" && linkedTaskIds.length > 0;
    if (role !== "user" && !task) return [];

    // What the card beside the map previews: the message without its attachment list.
    const line = splitDraft(content).text.replace(/\s+/g, " ").trim();
    const characters = Array.from(line);
    const label = characters.length > 140 ? characters.slice(0, 139).join("") + "…" : line;
    return [{ id, label: label || (task ? "Started a task" : "Attachment"), task }];
  });
}
