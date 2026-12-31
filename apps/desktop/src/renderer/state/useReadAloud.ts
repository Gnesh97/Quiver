import { useLayoutEffect, useRef, useState } from "react";
import {
  createReader, localVoices, RATES, speakableText, speechChunks,
  type Reader, type ReaderState,
} from "@/lib/read-aloud";

const storageKey = "quiver.readAloud";

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    return {
      rate: RATES.find(rate => rate === saved?.rate) ?? 1,
      voiceURI: typeof saved?.voiceURI === "string" ? saved.voiceURI : null,
    };
  } catch {
    return { rate: 1, voiceURI: null };
  }
}

export function useReadAloud(workspaceId: string | null | undefined, chatId: string | null) {
  const synth = typeof window === "undefined" ? undefined : window.speechSynthesis;
  const reader = useRef<Reader | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [state, setState] = useState<ReaderState>("idle");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [settings, setSettings] = useState(loadSettings);
  const voice = voices.find(v => v.voiceURI === settings.voiceURI)
    ?? voices.find(v => v.default) ?? voices[0];

  useLayoutEffect(() => {
    if (!synth) return;
    const refresh = () => setVoices(localVoices(synth.getVoices()));
    synth.addEventListener("voiceschanged", refresh);
    refresh();
    return () => synth.removeEventListener("voiceschanged", refresh);
  }, [synth]);

  useLayoutEffect(() => {
    const stop = () => reader.current?.stop();
    window.addEventListener("pagehide", stop);
    window.addEventListener("beforeunload", stop);
    return () => {
      stop();
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("beforeunload", stop);
    };
  }, [workspaceId, chatId]);

  useLayoutEffect(() => {
    if (!voice) reader.current?.stop();
    else reader.current?.setVoice({ rate: settings.rate, voiceURI: voice.voiceURI });
  }, [voice, settings.rate]);

  function readAloud(id: string, markdown: string) {
    if (!synth || !voice) return;
    reader.current?.stop();
    const chunks = speechChunks(speakableText(markdown));
    if (!chunks.length) return;
    const next = createReader(synth, chunks, status => {
      setState(status);
      if (status === "idle") {
        reader.current = null;
        setActiveId(null);
      }
    });
    next.setVoice({ rate: settings.rate, voiceURI: voice.voiceURI });
    reader.current = next;
    setActiveId(id);
    next.play();
  }

  function updateSettings(change: Partial<typeof settings>) {
    const next = { ...settings, ...change };
    setSettings(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Private sessions can still use the in-memory settings.
    }
  }

  return {
    activeId, state, voices, rate: settings.rate, voiceURI: voice?.voiceURI,
    readAloud, updateSettings,
    play: () => reader.current?.play(),
    pause: () => reader.current?.pause(),
    nextParagraph: () => reader.current?.nextParagraph(),
    stop: () => reader.current?.stop(),
  };
}
