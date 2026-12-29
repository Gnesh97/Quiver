import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { shortenDisplayPath } from "@/lib/path-shorten";
import type { SkillEntry, SkillTag } from "@/lib/skills";
import { cn } from "@/lib/utils";

/** What every row looks like: the skill on the left, what can be done with it on the right. */
export function RowLayout({ name, tags, description, problem, children, footer }: {
  name: string;
  tags: SkillTag[];
  description: string;
  /** Why the skill cannot be used, or why the last action failed. */
  problem: string | null;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5">
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="text-[13px] leading-6 font-medium [overflow-wrap:anywhere]">{name}</h3>
          {tags.map((tag) => (
            <span key={tag.text} className={cn("rounded-sm bg-secondary px-1.5 py-0.5 text-xs", tag.attention ? "text-attention" : "text-muted-foreground")}>
              {tag.text}
            </span>
          ))}
        </div>
        {description && <p title={description} className="line-clamp-2 text-xs leading-5 text-pretty text-muted-foreground [overflow-wrap:anywhere]">{description}</p>}
        {footer}
        {problem && <p role="alert" className="text-xs leading-5 text-failed [overflow-wrap:anywhere]">{problem}</p>}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-1">{children}</div>
    </div>
  );
}

/** A switch that shows the new position at once and goes back if it was refused. */
export function SkillSwitch({ label, checked, disabled, onChange, children }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (enabled: boolean) => Promise<void>;
  /** The text beside the switch; "On" or "Off" when there is none. */
  children?: ReactNode;
}) {
  const [wanted, setWanted] = useState<boolean | null>(null);
  const on = wanted ?? checked;
  return (
    <label className="ml-1 flex min-h-6 items-center gap-2 text-xs text-muted-foreground">
      {children ?? <span aria-hidden="true" className="w-5 text-right">{on ? "On" : "Off"}</span>}
      <Switch size="sm" aria-label={label} checked={on} disabled={disabled}
        onCheckedChange={(enabled) => {
          // Not disabled meanwhile: that would take the keyboard focus away.
          if (wanted !== null) return;
          setWanted(enabled);
          void onChange(enabled).finally(() => setWanted(null));
        }} />
    </label>
  );
}

export function SkillRow({ entry, actions, problem, onOpen, onToggle, onDelete }: {
  entry: SkillEntry;
  /** More buttons for this skill, and why the last of them failed. */
  actions?: ReactNode;
  problem?: string | null;
  onOpen: () => void;
  /** These resolve to what went wrong, or null. */
  onToggle: (enabled: boolean) => Promise<string | null>;
  onDelete: () => Promise<string | null>;
}) {
  const { skill, tags, editable, folder } = entry;
  // Two rows can have one name; then every control says which one it is for.
  const label = folder ? `${skill.name} in ${folder}` : skill.name;
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function remove() {
    setConfirming(false);
    setDeleting(true);
    setFailure(await onDelete());
    setDeleting(false);
  }

  return (
    <RowLayout name={skill.name} tags={tags} description={skill.description} problem={failure ?? problem ?? skill.error}
      footer={(skill.error || folder) && <p title={skill.dir} className="font-mono text-xs leading-5 text-subtle-foreground [overflow-wrap:anywhere]">{shortenDisplayPath(skill.dir)}</p>}>
      {actions}
      {editable ? (<>
        <Button type="button" size="xs" variant="ghost" aria-label={`Edit ${label}`} disabled={deleting} onClick={onOpen}>Edit</Button>
        <Button type="button" size="xs" variant="ghost" aria-label={`Delete ${label}`} disabled={deleting} onClick={() => setConfirming(true)}>
          {deleting ? "Deleting..." : "Delete"}
        </Button>
      </>) : skill.error === null && (
        <Button type="button" size="xs" variant="ghost" aria-label={`Read ${label}`} onClick={onOpen}>Read</Button>
      )}
      {/* A skill that is broken or not allowed is off, whatever its switch was set to. */}
      {skill.error === null && (
        <SkillSwitch label={`Use ${label}`} checked={skill.enabled && skill.trusted} disabled={!skill.trusted || deleting}
          onChange={async (enabled) => setFailure(await onToggle(enabled))} />
      )}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="leading-5 [overflow-wrap:anywhere]">Delete {label}</DialogTitle>
            <DialogDescription>
              The skill and all its files will be deleted. This cannot be undone. Tasks that already use it are not affected.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
            <Button type="button" variant="destructive" onClick={() => void remove()}>Delete skill</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </RowLayout>
  );
}
