import type { Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { toastFor } from "@/lib/view";

export function SettingsDialog({ open, onOpenChange, workspace, error, syncing, onSync }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspace: Workspace | undefined;
  error: string | null;
  syncing: boolean;
  onSync: (allowBootstrapCommands?: boolean) => void;
}) {
  const failure = error ? toastFor(error) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Project settings and the background service.</DialogDescription>
        </DialogHeader>
        {failure && (
          <div role="alert" className="rounded-md border border-destructive/40 p-2 text-xs">
            <p className="font-medium">{failure.title}</p>
            <p>{failure.description}</p>
            <details><summary className="cursor-pointer">Details</summary><p className="break-all font-mono">{failure.details}</p></details>
          </div>
        )}
        {workspace && (
          <section className="flex flex-col gap-3">
            <h3 className="font-medium">Project: {workspace.name}</h3>
            <Button variant="outline" className="self-start" disabled={syncing} onClick={() => onSync()}>Reload project settings</Button>
            <label className="flex items-start gap-3">
              <Switch checked={workspace.allowBootstrapCommands} disabled={syncing} onCheckedChange={(value) => onSync(value)} />
              <span className="flex flex-col">
                <span>Allow project setup commands</span>
                <span className="text-xs text-muted-foreground">These run commands written in this repository's .acp.yaml on your computer.</span>
              </span>
            </label>
          </section>
        )}
        <section className="flex flex-col gap-2 border-t pt-3">
          <h3 className="font-medium">Background service</h3>
          <p className="text-xs text-muted-foreground">It keeps running after you close the window, so tasks can finish. Stop it before you update or uninstall the app.</p>
          <Button variant="destructive" className="self-start" onClick={() => void window.acpBridge.stopServiceAndQuit()}>
            Stop background service and quit
          </Button>
        </section>
      </DialogContent>
    </Dialog>
  );
}
