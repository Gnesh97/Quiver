import { baseFileName } from "./file-links";

export const RATES = [0.75, 1, 1.25, 1.5, 2] as const;

function spokenUrl(url: string): string {
  const match = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)\b/i.exec(url);
  if (!match) return "link";
  return (match[1]?.toLowerCase() === "pull" ? "pull request " : "issue ") + match[2];
}

export function speakableText(markdown: string): string {
  let skipped = false;
  function skipCode() {
    if (skipped) return "";
    skipped = true;
    return "Code skipped.";
  }

  return markdown.replace(/\r\n?/g, "\n")
    // A backtick fence has no backtick after it, or the line is inline code. Fences may sit in a quote.
    .replace(/^[ \t]*(?:>[ \t]*)*(`{3,}(?![^\n]*`)|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*(?:>[ \t]*)*\1[`~]*[ \t]*$|(?![\s\S]))/gm, skipCode)
    .replace(/^(?:diff --git |--- [^\n]+\n\+\+\+ |@@ -\d)[^\n]*(?:\n(?:[ +\\-]|@@ |index |--- |\+\+\+ |diff --git )[^\n]*)*/gm, skipCode)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) => {
      const target = spokenUrl(url);
      return label === url ? target : label + " " + target;
    })
    .replace(/https?:\/\/[^\s<>()`]+/gi, url => {
      const target = url.replace(/[.,;:!?]+$/, "");
      return spokenUrl(target) + url.slice(target.length);
    })
    .replace(/^[ \t]*(?:>[ \t]*|#{1,6} |[-*+] |\d+[.)] )+/gm, "")
    .replace(/^[ \t]*(?:[-*_]{3,}|={3,})[ \t]*$/gm, "")
    // Only markup goes: "<=" and "=>" are part of the sentence, and a tag in inline code is what it names.
    .replace(/(`[^`\n]*`)|<((?:pull request|issue) \d+|link)>|<\/?(?:br|details|summary|sub|sup|kbd)[ \t]*\/?>/gi,
      (_, code, target) => code ?? target ?? "")
    .replace(/`([^`\n]*)`|(\*\*|~~|\*|(?<!\w)__?)(?=\S)(.+?)\2/g, "$1$3")
    .replace(/`/g, "")
    .replace(/(?:[A-Za-z]:)?(?:[\w.~-]*[/\\])*[\w.-]+\.\w+:\d+\b/g, location => {
      const colon = location.lastIndexOf(":");
      return baseFileName(location.slice(0, colon)) + " line " + location.slice(colon + 1);
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface SpeechChunk { text: string; paragraph: number }

export function speechChunks(text: string, max = 400): SpeechChunk[] {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("Invalid speech chunk length");
  const chunks: SpeechChunk[] = [];
  for (const [paragraph, block] of text.trim().split(/\n\s*\n/).entries()) {
    let rest = block.trim();
    while (rest.length > max) {
      const prefix = rest.slice(0, max + 1);
      const sentence = prefix.match(/.*[.!?](?=\s)/s)?.[0].length;
      const space = prefix.search(/\s\S*$/);
      const end = sentence || (space > 0 ? space : max);
      chunks.push({ text: rest.slice(0, end).trimEnd(), paragraph });
      rest = rest.slice(end).trimStart();
    }
    if (rest) chunks.push({ text: rest, paragraph });
  }
  return chunks;
}

export function localVoices(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return voices.filter(voice => voice.localService === true);
}

interface VoiceSettings { rate: number; voiceURI: string | null }
export type ReaderState = "playing" | "paused" | "idle";

export interface Reader {
  play(): void;
  pause(): void;
  nextParagraph(): void;
  stop(): void;
  setVoice(v: VoiceSettings): void;
}

export function createReader(
  synth: SpeechSynthesis,
  chunks: SpeechChunk[],
  onState: (state: ReaderState) => void,
  makeUtterance = (text: string) => new SpeechSynthesisUtterance(text),
): Reader {
  let index = 0;
  // Where in the current chunk the voice last started a word.
  let offset = 0;
  let generation = 0;
  let state: ReaderState = "idle";
  let settings: VoiceSettings = { rate: 1, voiceURI: null };

  function transition(next: ReaderState) {
    if (state === next) return;
    state = next;
    onState(state);
  }

  function cancel() {
    generation++;
    synth.cancel();
  }

  function stop() {
    if (state !== "idle") cancel();
    index = 0;
    offset = 0;
    transition("idle");
  }

  function speak() {
    const chunk = chunks[index];
    if (!chunk) return stop();
    const from = offset;
    const utterance = makeUtterance(chunk.text.slice(from));
    utterance.rate = settings.rate;
    const voice = localVoices(synth.getVoices()).find(v => v.voiceURI === settings.voiceURI);
    if (voice) utterance.voice = voice;

    const current = ++generation;
    utterance.onboundary = (event) => {
      if (current === generation) offset = from + event.charIndex;
    };
    utterance.onend = () => {
      if (current !== generation) return;
      offset = 0;
      index++;
      speak();
    };
    utterance.onerror = () => {
      if (current === generation) stop();
    };
    synth.speak(utterance);
  }

  return {
    play() {
      if (state === "playing" || !chunks.length) return;
      transition("playing");
      speak();
    },
    pause() {
      if (state !== "playing") return;
      transition("paused");
      // Not synth.pause(): Windows voices play on to the end of their buffer. Cancel, and go on from the last word.
      cancel();
    },
    nextParagraph() {
      if (state === "idle") return;
      const paragraph = chunks[index]!.paragraph;
      index = chunks.findIndex(chunk => chunk.paragraph > paragraph);
      if (index < 0) return stop();
      offset = 0;
      cancel();
      if (state === "playing") speak();
    },
    stop,
    setVoice(next) {
      if (settings.rate === next.rate && settings.voiceURI === next.voiceURI) return;
      settings = next;
      if (state === "idle") return;
      cancel();
      if (state === "playing") speak();
    },
  };
}
