import { useCallback, useState } from "react";
import type { ChatMessage, ChatSession } from "@acp/shared";
import { mergeMessages, upsertNewest, withoutKey } from "./upsert";

export function useChatStore() {
  const [chats, setChats] = useState<ChatSession[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [messagesByChat, setMessagesByChat] = useState<Record<string, ChatMessage[]>>({});
  const [streamingByChat, setStreamingByChat] = useState<Record<string, string>>({});
  const [draftByChat, setDraftByChat] = useState<Record<string, string>>({});

  const updateChatSession = useCallback((session: ChatSession) => {
    setChats((prev) => upsertNewest(prev, session));
    // No membership while running means a failover: drop the failed attempt's partial text.
    if (session.status !== "running" || !session.membershipId) setStreamingByChat((prev) => withoutKey(prev, session.id));
  }, []);

  const addChatMessage = useCallback((message: ChatMessage) => {
    setMessagesByChat((prev) => mergeMessages(prev, message.chatSessionId, [message]));
    if (message.role !== "user") setStreamingByChat((prev) => withoutKey(prev, message.chatSessionId));
  }, []);

  return {
    chats, setChats, selectedChatId, setSelectedChatId, messagesByChat, setMessagesByChat,
    streamingByChat, setStreamingByChat, draftByChat, setDraftByChat, updateChatSession, addChatMessage
  };
}

export type ChatStore = ReturnType<typeof useChatStore>;
