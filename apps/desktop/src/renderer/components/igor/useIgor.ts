import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { igorEvents, type IgorSnapshot } from "../../lib/igor-events";
import { nextIgorState, resolveIgorState, transitionIgorState, type IgorSignals, type IgorState } from "../../lib/igor-state";

export function useIgor(snapshot: IgorSnapshot, live: IgorSignals, enabled: boolean, reduceMotion: boolean) {
  const previous = useRef<IgorSnapshot | null>(null);
  const greeted = useRef(new Set<string>());
  const [state, setState] = useState<IgorState>("idle");
  const [systemReduced, setSystemReduced] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);

  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setSystemReduced(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = enabled ? snapshot : null;
    if (!enabled) return;
    const signals = { ...live, ...igorEvents(before, snapshot) };
    if (signals.greeting) {
      const key = JSON.stringify([snapshot.workspace, snapshot.chat]);
      signals.greeting = !greeted.current.has(key);
      greeted.current.add(key);
    }
    const reset = before?.workspace !== snapshot.workspace || before.chat !== snapshot.chat;
    const next = reset ? resolveIgorState(signals) : transitionIgorState(state, signals);
    if (next !== state) setState(next);
  });

  return {
    state,
    reduceMotion: reduceMotion || systemReduced,
    onEnded: () => setState(nextIgorState(state, live))
  };
}
