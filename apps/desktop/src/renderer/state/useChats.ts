import { useCallback, useState } from "react";
import type { ChatMessage, ChatSession } from "@acp/shared";
import type { Drafts } from "../lib/composer";
import type { SkillChips } from "../lib/skill-input";
import { mergeMessages, upsertChatSession, withoutKey } from "./upsert";

export function useChatStore() {
  const [chats, setChats] = useState<ChatSession[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [messagesByChat, setMessagesByChat] = useState<Record<string, ChatMessage[]>>({});
  const [streamingByChat, setStreamingByChat] = useState<Record<string, string>>({});
  // Everything typed in the composer, keyed by draftKey().
  const [drafts, setDrafts] = useState<Drafts>({});
  // The skills chosen for each of those texts.
  const [skillChips, setSkillChips] = useState<SkillChips>({});

  const updateChatSession = useCallback((session: ChatSession) => {
    setChats((prev) => upsertChatSession(prev, session));
    // No membership while running means a failover: drop the failed attempt's partial text.
    if (session.status !== "running" || !session.membershipId) setStreamingByChat((prev) => withoutKey(prev, session.id));
  }, []);

  const addChatMessage = useCallback((message: ChatMessage) => {
    setMessagesByChat((prev) => mergeMessages(prev, message.chatSessionId, [message]));
    if (message.role !== "user") setStreamingByChat((prev) => withoutKey(prev, message.chatSessionId));
  }, []);

  return {
    chats, setChats, selectedChatId, setSelectedChatId, messagesByChat, setMessagesByChat,
    streamingByChat, setStreamingByChat, drafts, setDrafts, skillChips, setSkillChips, updateChatSession, addChatMessage
  };
}

export type ChatStore = ReturnType<typeof useChatStore>;
