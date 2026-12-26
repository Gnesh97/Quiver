import type { UpdateState } from "../../main/update-state";
import { Button } from "@/components/ui/button";
import { updateText } from "@/lib/copy";
import { useUpdate } from "@/state/useUpdate";

const SHOWN: UpdateState["status"][] = ["available", "downloading", "downloaded", "manual-download", "busy-deferred"];

/** A thin line above the app. It never takes the focus. */
export function UpdateNotice({ state }: { state: UpdateState }) {
  // A failed install is shown too: the app has to be opened again.
  const isFailed = state.status === "error" && state.problem === "install";
  if (!isFailed && (state.dismissed || !SHOWN.includes(state.status))) return null;
  const update = () => window.acpBridge.update;
  const isBlocked = state.problem === "blocked";
  // Where the app cannot install, the release page is the way left.
  const offersPage = state.status === "manual-download" || isBlocked || isFailed;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 border-b bg-card px-3 py-1 text-xs">
      <span className="min-w-0 flex-1">{updateText(state)}</span>
      {state.status === "available" && <Button size="xs" onClick={() => void update().download()}>Download</Button>}
      {offersPage && <Button size="xs" onClick={() => void update().openRelease()}>Download update</Button>}
      {!isBlocked && (state.status === "downloaded" || state.status === "busy-deferred") && <Button size="xs" onClick={() => void update().install()}>Restart to update</Button>}
      {!isFailed && <Button size="xs" variant="ghost" onClick={() => void update().dismiss()}>Later</Button>}
    </div>
  );
}

export function UpdateBanner() {
  const state = useUpdate();
  return state && <UpdateNotice state={state} />;
}
