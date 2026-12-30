export type IgorState =
  | "idle"
  | "alert_start"
  | "thinking"
  | "working_typing"
  | "working_overdrive"
  | "reviewing"
  | "waiting_approval"
  | "done_celebrate"
  | "failed"
  | "greeting_wave";

export function igorStatusLabel(state: IgorState): "Idle" | "Working" | "Reviewing" | "Waiting" | "Failed" {
  switch (state) {
    case "alert_start":
    case "thinking":
    case "working_typing":
    case "working_overdrive":
      return "Working";
    case "reviewing": return "Reviewing";
    case "waiting_approval": return "Waiting";
    case "failed": return "Failed";
    default: return "Idle";
  }
}

export interface IgorSignals {
  waitingApproval?: boolean;
  failed?: boolean;
  completed?: boolean;
  reviewing?: boolean;
  activeWorkers?: number;
  thinking?: boolean;
  greeting?: boolean;
}

export interface IgorClip {
  mode: "loop" | "one-shot";
  file: string;
  durationMs: number;
  nextState: IgorState | "live" | null;
}

export type IgorManifest = Readonly<Partial<Record<IgorState, IgorClip>>>;

export function resolveIgorState(signals: IgorSignals): IgorState {
  if (signals.waitingApproval) return "waiting_approval";
  if (signals.failed) return "failed";
  if (signals.completed) return "done_celebrate";
  if (signals.reviewing) return "reviewing";
  if ((signals.activeWorkers ?? 0) >= 2) return "working_overdrive";
  if (signals.activeWorkers === 1) return "working_typing";
  if (signals.thinking) return "thinking";
  if (signals.greeting) return "greeting_wave";
  return "idle";
}

export function resolveIgorClip(state: IgorState, manifest: IgorManifest): IgorClip | undefined {
  return manifest[state];
}

export function transitionIgorState(currentState: IgorState, signals: IgorSignals): IgorState {
  const nextState = resolveIgorState(signals);
  if (nextState === "waiting_approval" || nextState === "failed") return nextState;
  if (currentState === "alert_start" || currentState === "failed" || currentState === "done_celebrate") {
    return currentState;
  }
  if (currentState === "greeting_wave" && nextState === "idle") return currentState;
  if (currentState === "idle" && (nextState === "working_typing" || nextState === "working_overdrive")) {
    return "alert_start";
  }
  return nextState;
}

export function nextIgorState(currentState: IgorState, signals: IgorSignals): IgorState {
  if (currentState === "alert_start" || currentState === "failed" || currentState === "done_celebrate" || currentState === "greeting_wave") {
    const { waitingApproval, reviewing, activeWorkers, thinking } = signals;
    return resolveIgorState({ waitingApproval, reviewing, activeWorkers, thinking });
  }
  return currentState;
}
