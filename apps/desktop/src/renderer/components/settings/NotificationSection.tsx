import { useEffect, useState } from "react";
import type { NotificationPrefs } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

const filters = [
  { key: "ready", label: "Ready to review" },
  { key: "failed", label: "Failed tasks" },
  { key: "waiting", label: "Waiting for you" },
  { key: "spec", label: "Specs to approve" }
] as const;

export function NotificationSection() {
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void window.acpBridge.notifications.getPrefs().then((loaded) => {
      if (!cancelled) setPrefs(loaded);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (!prefs) return null;

  const updatePrefs = (next: NotificationPrefs) => {
    setSaving(true);
    setSaveError(false);
    void window.acpBridge.notifications.setPrefs(next)
      .then(setPrefs)
      .catch(() => setSaveError(true))
      .finally(() => setSaving(false));
  };

  return (
    <section aria-label="Notifications" className="flex flex-col gap-2 border-t pt-3">
      <h3 className="font-medium">
        <label className="flex items-center gap-3">
          <Switch checked={prefs.enabled} disabled={saving} onCheckedChange={(enabled) => updatePrefs({ ...prefs, enabled })} />
          <span>Notifications</span>
        </label>
      </h3>
      {filters.map(({ key, label }) => (
        <label key={key} className="flex items-center gap-3">
          <Switch
            checked={prefs[key]}
            disabled={!prefs.enabled || saving}
            onCheckedChange={(checked) => updatePrefs({ ...prefs, [key]: checked })}
          />
          <span>{label}</span>
        </label>
      ))}
      {saveError && <p role="alert" className="text-xs text-failed">Could not save notification settings. Try again.</p>}
      <Button variant="outline" className="self-start" onClick={() => void window.acpBridge.notifications.test().catch(() => {})}>
        Send test notification
      </Button>
    </section>
  );
}
