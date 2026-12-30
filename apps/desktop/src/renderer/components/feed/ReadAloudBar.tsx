import { Pause, Play, SkipForward, Square, Volume2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RATES } from "@/lib/read-aloud";
import type { useReadAloud } from "@/state/useReadAloud";

interface ReadAloudBarProps {
  reader: ReturnType<typeof useReadAloud>;
  messageId: string;
  markdown: string;
}

const selectClass = "h-7 rounded-md border bg-background px-1 text-xs";

export function ReadAloudBar({ reader, messageId, markdown }: ReadAloudBarProps) {
  if (!reader.voices.length || !markdown.trim()) return null;
  if (reader.activeId !== messageId) {
    return (
      <Button type="button" variant="ghost" size="sm" className="self-start text-muted-foreground"
        onClick={() => reader.readAloud(messageId, markdown)}>
        <Volume2 /> Read aloud
      </Button>
    );
  }

  const playing = reader.state === "playing";
  return (
    <div role="group" aria-label="Read aloud" className="flex flex-wrap items-center gap-1">
      <Button type="button" variant="ghost" size="sm" onClick={playing ? reader.pause : reader.play}>
        {playing ? <><Pause /> Pause</> : <><Play /> Play</>}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={reader.nextParagraph}
        aria-label="Next paragraph" title="Next paragraph">
        <SkipForward />
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={reader.stop}>
        <Square /> Stop
      </Button>
      <select className={selectClass} aria-label="Speed" value={reader.rate}
        onChange={event => reader.updateSettings({ rate: Number(event.target.value) })}>
        {RATES.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
      </select>
      <select className={selectClass + " max-w-full"} aria-label="Voice" value={reader.voiceURI}
        onChange={event => reader.updateSettings({ voiceURI: event.target.value })}>
        {reader.voices.map(voice => (
          <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} ({voice.lang})</option>
        ))}
      </select>
    </div>
  );
}
