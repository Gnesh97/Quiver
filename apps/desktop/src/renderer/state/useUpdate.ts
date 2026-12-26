import { useEffect, useState } from "react";
import type { UpdateState } from "../../main/update-state";

/** Null until the app has said where its own update stands. */
export function useUpdate(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    let cancelled = false;
    const stop = window.acpBridge.update.onState(setState);
    // What was sent in the meantime is newer than this answer.
    void window.acpBridge.update.getState().then((first) => { if (!cancelled) setState((current) => current ?? first); });
    return () => { cancelled = true; stop(); };
  }, []);
  return state;
}
