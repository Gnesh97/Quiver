import { useState, type ReactNode } from "react";
import type { Checkpoint } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface CheckpointTimelineProps {
  /** Oldest first. */
  checkpoints: Checkpoint[];
  defaultPrompt: string;
  canRewind: boolean;
  modelPicker: ReactNode;
  modelAvailable: boolean;
  onOpen: () => void;
  /** Resolves to whether the new task started. */
  onRewind: (checkpointId: string, prompt: string) => Promise<boolean>;
}

export function CheckpointTimeline({ checkpoints, defaultPrompt, canRewind, modelPicker, modelAvailable, onOpen, onRewind }: CheckpointTimelineProps) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [starting, setStarting] = useState(false);

  async function start() {
    if (!chosen || !prompt.trim() || !modelAvailable || starting) return;
    setStarting(true);
    if (await onRewind(chosen, prompt.trim())) setChosen(null);
    setStarting(false);
  }

  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-subtle-foreground">Restore points</h3>
      {checkpoints.length === 0 && <p className="text-muted-foreground">Restore points appear here after each run.</p>}
      <ol className="flex flex-col gap-2">
        {checkpoints.map((checkpoint) => (
          <li key={checkpoint.id} className="flex items-center gap-2 rounded-md border p-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{checkpoint.label}</span>
              <time dateTime={checkpoint.createdAt} className="text-muted-foreground">{new Date(checkpoint.createdAt).toLocaleString()}</time>
            </span>
            <Button type="button" size="xs" variant="outline" disabled={!canRewind}
              onClick={() => { onOpen(); setPrompt(defaultPrompt); setChosen(checkpoint.id); }}>
              Try again from here
            </Button>
          </li>
        ))}
      </ol>
      <Dialog open={chosen !== null} onOpenChange={(open) => { if (!open) setChosen(null); }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Start again from this point</DialogTitle>
            <DialogDescription>A new task starts with the files as they were here. This task stays as it is.</DialogDescription>
          </DialogHeader>
          <textarea aria-label="Instructions for the new task" rows={5} value={prompt} onChange={(event) => setPrompt(event.target.value)}
            className="w-full resize-y rounded-md border bg-card p-2 text-sm focus-visible:outline-2 focus-visible:outline-ring" />
          <div className="flex flex-wrap items-center gap-2">{modelPicker}</div>
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
            <Button type="button" disabled={!prompt.trim() || !modelAvailable || starting} onClick={() => void start()}>
              {starting ? "Starting..." : "Start new task"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
