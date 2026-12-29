import { Switch } from "@/components/ui/switch";
import type { AppearancePrefs, IgorPlacement } from "@/lib/appearance";

const placements: { value: IgorPlacement; label: string }[] = [
  { value: "team-card", label: "Team card" },
  { value: "sidebar", label: "Sidebar dock" }
];

function PreferenceSwitch({ label, description, ...props }: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-4 has-disabled:opacity-50">
      <span className="flex flex-col gap-0.5">
        <span className="font-medium">{label}</span>
        <span className="text-xs text-muted-foreground">{description}</span>
      </span>
      <Switch {...props} aria-label={label} className="transition-[background-color,border-color,transform,scale] active:scale-[0.97] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]" />
    </label>
  );
}

export function AppearanceSection({ prefs, onChange }: {
  prefs: AppearancePrefs;
  onChange: (next: AppearancePrefs) => void;
}) {
  return (
    <>
      <div className="rounded-lg border border-white/[0.07] bg-surface p-3.5 flex flex-col gap-3">
        <h3 className="font-semibold">Companion</h3>
        <PreferenceSwitch
          label="Show Igor"
          description="Show the animated companion in the empty chat and selected dock."
          checked={prefs.showIgor}
          onCheckedChange={(showIgor) => onChange({ ...prefs, showIgor })}
        />
        <PreferenceSwitch
          label="Follow cursor"
          description="Let Igor glance toward your pointer while waiting."
          checked={prefs.igorFollowCursor}
          disabled={!prefs.showIgor}
          onCheckedChange={(igorFollowCursor) => onChange({ ...prefs, igorFollowCursor })}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">Placement</span>
          <div role="group" aria-label="Placement" className="flex rounded-lg bg-canvas p-0.5">
            {placements.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                disabled={!prefs.showIgor}
                aria-pressed={prefs.igorPlacement === value}
                onClick={() => onChange({ ...prefs, igorPlacement: value })}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground enabled:hover:text-foreground aria-pressed:bg-elevated aria-pressed:text-foreground disabled:opacity-50 transition-[color,background-color,transform,scale] active:scale-[0.97] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)]"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="rounded-lg border border-white/[0.07] bg-surface p-3.5">
        <PreferenceSwitch
          label="Reduce motion"
          description="Turn off animations across the app, in addition to your system setting."
          checked={prefs.reduceMotionOverride}
          onCheckedChange={(reduceMotionOverride) => onChange({ ...prefs, reduceMotionOverride })}
        />
      </div>
    </>
  );
}
