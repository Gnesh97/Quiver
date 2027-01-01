import { useState } from "react";
import type { SkillRef } from "@acp/shared";
import { skillKey } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { splitDraft } from "@/lib/attachments";
import { skillScopeLabel } from "@/lib/copy";

const CHIP = "max-w-full truncate rounded-md border border-transparent bg-secondary px-2 py-0.5";

/** The message that goes to the Lead after its reply. */
export function QueuedMessage({ text, skills, stamp, replying, canSendNow, onSendNow, onEdit, onRemove }: {
  text: string;
  skills?: SkillRef[];
  /** Changes when the chat moves on, which makes Send now available again. */
  stamp: string;
  replying: boolean;
  canSendNow: boolean;
  onSendNow: () => Promise<boolean>;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const [pressed, setPressed] = useState<string | null>(null);
  const { text: typed, refs } = splitDraft(text);
  return (
    <section aria-label="Waiting to send" className="flex flex-col gap-1.5 rounded-lg border bg-card px-3 py-2 text-xs">
      <p className="text-subtle-foreground">Waiting to send</p>
      <p className="max-h-24 overflow-auto text-sm break-words whitespace-pre-wrap">{typed}</p>
      {(skills?.length || refs.length > 0) && (
        <ul className="flex flex-wrap gap-1.5">
          {skills?.map((skill) => <li key={skillKey(skill)} className={CHIP} title={skillScopeLabel(skill.scope)}>{skill.name}</li>)}
          {refs.map((ref) => <li key={ref} className={CHIP}>{ref.split("/").pop()}</li>)}
        </ul>
      )}
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="xs" variant="ghost" onClick={onRemove}>Remove</Button>
        <Button type="button" size="xs" variant="outline" onClick={onEdit}>Edit</Button>
        {canSendNow && (
          <Button type="button" size="xs" disabled={pressed === stamp} title={replying ? "Stops the reply and sends this" : undefined}
            onClick={() => {
              setPressed(stamp);
              void onSendNow().then((sent) => { if (!sent) setPressed(null); });
            }}>
            Send now
          </Button>
        )}
      </div>
    </section>
  );
}
