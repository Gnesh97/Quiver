import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { shortenDisplayPath } from "@/lib/path-shorten";
import { CLI_CHOICES, toolNames, type CliChoice, type CliEntry } from "@/lib/skills";
import { RowLayout, SkillSwitch } from "./SkillRow";

/** A skill that an AI tool has in its own folder, and what the user wants Quiver to do with it. */
export function CliSkillRow({ entry, moveBlocked = false, onOpen, onChoose, onUndo, onToggle }: {
  entry: CliEntry;
  /** Quiver has other content under this name, so this one cannot be moved in. */
  moveBlocked?: boolean;
  onOpen: () => void;
  /** These resolve to what went wrong, or null. */
  onChoose: (choice: CliChoice) => Promise<string | null>;
  onUndo: () => Promise<string | null>;
  onToggle: (enabled: boolean) => Promise<string | null>;
}) {
  const { cli, skill, tags } = entry;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const acted = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);

  // The button that was pressed is disabled or replaced by now, so the focus goes to what took its place.
  const controlsRef = useRef<HTMLSpanElement>(null);
  const focusControl = () => controlsRef.current?.querySelector("button")?.focus({ preventScroll: true });
  useEffect(() => {
    if (!busy && acted.current && document.activeElement === document.body) focusControl();
  }, [busy]);

  async function act(action: () => Promise<string | null>) {
    acted.current = true;
    setBusy(true);
    setFailure(await action());
    setBusy(false);
  }

  function pick(choice: CliChoice) {
    if (choice === "move") setConfirming(true);
    else void act(() => onChoose(choice));
  }

  // A broken skill can only be ignored; one that was moved can only be moved back.
  const choices = CLI_CHOICES.filter(({ value }) => value !== cli.choice && (cli.error === null || value === "ignore") && !(moveBlocked && value === "move"));

  return (
    <RowLayout name={cli.name} tags={tags} description={cli.description} problem={failure ?? cli.error}
      footer={(<>
        <p title={cli.path} className="truncate text-xs leading-5 text-subtle-foreground">
          {cli.nativeAdapters.length > 0 && `${toolNames(cli.nativeAdapters)}, `}<span className="font-mono">{shortenDisplayPath(cli.path)}</span>
        </p>
        {moveBlocked && cli.choice !== "moved" && (
          <p className="text-xs leading-5 text-muted-foreground">Quiver already has a skill with this name. To use this version, delete that one first.</p>
        )}
      </>)}>
      {skill && skill.error === null && (<>
        <Button type="button" size="xs" variant="ghost" aria-label={`Read ${cli.name}`} onClick={onOpen}>Read</Button>
        <SkillSwitch label={`Offer to other tools: ${cli.name}`} checked={skill.enabled} disabled={busy}
          onChange={async (enabled) => setFailure(await onToggle(enabled))}>Offer to other tools</SkillSwitch>
      </>)}
      <span ref={controlsRef} className="contents">{cli.choice === "moved" ? (
        <Button type="button" size="xs" variant="ghost" aria-label={`Undo move of ${cli.name}`} disabled={busy} onClick={() => void act(onUndo)}>
          {busy ? "Moving back..." : "Undo move"}
        </Button>
      ) : choices.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="xs" variant={cli.choice === "pending" ? "outline" : "ghost"} disabled={busy}
              aria-label={`${cli.choice === "pending" ? "Choose" : "Change"} what to do with ${cli.name}`}>
              {busy ? "Saving..." : cli.choice === "pending" ? "Choose" : "Change"}<ChevronDown aria-hidden="true" data-icon="inline-end" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72">
            {choices.map(({ value, label, description }) => (
              <DropdownMenuItem key={value} className="flex-col items-start gap-0" onSelect={() => pick(value)}>
                <span>{label}</span>
                <span className="text-xs text-muted-foreground">{description}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}</span>
      <Dialog open={confirming} onOpenChange={(open) => { if (!busy) setConfirming(open); }}>
        <DialogContent showCloseButton={false} onCloseAutoFocus={(event) => { event.preventDefault(); focusControl(); }}>
          <DialogHeader>
            <DialogTitle className="leading-5 [overflow-wrap:anywhere]">Move {cli.name} to Quiver</DialogTitle>
            <DialogDescription>Quiver keeps a copy and moves the original to a backup folder. You can undo this.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline" disabled={busy}>Cancel</Button></DialogClose>
            <Button type="button" disabled={busy} onClick={() => void act(() => onChoose("move")).then(() => setConfirming(false))}>
              {busy ? "Moving..." : "Move to Quiver"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </RowLayout>
  );
}
