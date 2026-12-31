import type { ChatMessage } from "@acp/shared";

export function minimapItems(messages: ChatMessage[]): { id: string; label: string; task: boolean }[] {
  return messages.flatMap(({ id, role, content, linkedTaskIds }): { id: string; label: string; task: boolean }[] => {
    if (role === "assistant" && linkedTaskIds.length > 0) {
      return [{ id, label: "Started a task", task: true }];
    }
    if (role !== "user") return [];

    const line = content.split(/\r\n?|\n/, 1)[0]!.trim();
    const characters = Array.from(line);
    const label = characters.length > 60 ? characters.slice(0, 59).join("") + "…" : line;
    return [{ id, label, task: false }];
  });
}
