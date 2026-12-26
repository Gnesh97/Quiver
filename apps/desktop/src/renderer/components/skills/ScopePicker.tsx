import type { InstallScope, ScopeChoice } from "@/lib/skill-install";
import { cn } from "@/lib/utils";

/** Who may use a skill that is about to be added. */
export function ScopePicker({ name, choices, value, disabled, onChange }: {
  /** Tells the groups on one page apart. */
  name: string;
  choices: ScopeChoice[];
  value: InstallScope;
  disabled: boolean;
  onChange: (value: InstallScope) => void;
}) {
  return (
    <fieldset disabled={disabled} className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-xs font-medium">Use it in</legend>
      {/* The two choices sit side by side where there is room. */}
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => (
          <label key={choice.value}
            className={cn("flex flex-1 basis-56 items-start gap-2 rounded-md border px-2.5 py-2 text-xs leading-5 has-focus-visible:ring-3 has-focus-visible:ring-ring/40",
              choice.value === value ? "border-ring bg-accent/50" : "hover:bg-accent/30", disabled && "opacity-50")}>
            <input type="radio" name={name} checked={choice.value === value} onChange={() => onChange(choice.value)} className="mt-1 size-3.5 shrink-0 accent-primary outline-none" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="block text-[13px]">{choice.label}</span>
              <span className="block text-muted-foreground">{choice.description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
