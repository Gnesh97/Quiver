import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { updateStatusText } from "@/lib/copy";
import { useUpdate } from "@/state/useUpdate";

export function UpdateSection() {
  const state = useUpdate();
  const [isAsking, setAsking] = useState(false);
  if (!state) return null;
  const update = window.acpBridge.update;
  const check = () => {
    setAsking(true);
    void update.check().finally(() => setAsking(false));
  };
  return (
    <section aria-label="Updates" className="flex flex-col gap-2 border-t pt-3">
      <h3 className="font-medium">Version {state.currentVersion}</h3>
      <label className="flex items-center gap-3">
        <Switch checked={state.autoCheck} onCheckedChange={(on) => void update.setAutoCheck(on)} />
        <span>Automatically check for updates</span>
      </label>
      <p role="status" className="text-xs text-muted-foreground">{updateStatusText(state)}</p>
      <div className="flex items-center gap-2">
        <Button variant="outline" disabled={isAsking || state.status === "checking"} onClick={check}>Check for updates</Button>
        <Button variant="link" onClick={() => void update.openRelease()}>Release notes</Button>
      </div>
    </section>
  );
}
