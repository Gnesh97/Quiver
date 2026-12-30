import { describe, expect, it } from "vitest";
import {
  type IgorManifest,
  type IgorSignals,
  type IgorState,
  igorStatusLabel,
  nextIgorState,
  resolveIgorClip,
  resolveIgorState,
  transitionIgorState
} from "./igor-state";

it.each([
  ["idle", "Idle"],
  ["alert_start", "Working"],
  ["thinking", "Working"],
  ["working_typing", "Working"],
  ["working_overdrive", "Working"],
  ["reviewing", "Reviewing"],
  ["waiting_approval", "Waiting"],
  ["done_celebrate", "Idle"],
  ["failed", "Failed"],
  ["greeting_wave", "Idle"],
] as const)("labels %s as %s", (state, label) => {
  expect(igorStatusLabel(state)).toBe(label);
});

describe("resolveIgorState", () => {
  const cases: [IgorSignals, IgorState][] = [
    [{}, "idle"],
    [{ greeting: true }, "greeting_wave"],
    [{ thinking: true, greeting: true }, "thinking"],
    [{ activeWorkers: 1, thinking: true }, "working_typing"],
    [{ activeWorkers: 2, thinking: true }, "working_overdrive"],
    [{ activeWorkers: 4 }, "working_overdrive"],
    [{ reviewing: true, activeWorkers: 2 }, "reviewing"],
    [{ completed: true, reviewing: true }, "done_celebrate"],
    [{ failed: true, completed: true }, "failed"],
    [{ waitingApproval: true, failed: true }, "waiting_approval"]
  ];

  it.each(cases)("resolves %j as %s", (signals, state) => {
    expect(resolveIgorState(signals)).toBe(state);
  });
});

describe("resolveIgorClip", () => {
  const manifest: IgorManifest = {
    idle: { mode: "loop", file: "idle.webm", durationMs: 2000, nextState: null },
    alert_start: { mode: "one-shot", file: "alert_start.webm", durationMs: 300, nextState: "live" },
    greeting_wave: { mode: "one-shot", file: "greeting_wave.webm", durationMs: 1400, nextState: "idle" }
  };

  it.each(["idle", "alert_start", "greeting_wave"] as const)("returns the manifest entry for %s", (state) => {
    expect(resolveIgorClip(state, manifest)).toBe(manifest[state]);
  });

  it("returns undefined for a missing manifest entry", () => {
    expect(resolveIgorClip("reviewing", manifest)).toBeUndefined();
  });
});

describe("transitionIgorState", () => {
  it.each([1, 2])("starts the alert when %i workers start from idle", (activeWorkers) => {
    expect(transitionIgorState("idle", { activeWorkers })).toBe("alert_start");
  });

  it("starts worker activity directly from thinking", () => {
    expect(transitionIgorState("thinking", { activeWorkers: 1 })).toBe("working_typing");
  });

  it.each([{}, { activeWorkers: 1 }, { reviewing: true }, { completed: true }])(
    "holds the alert until it ends when signals change to %j",
    (signals) => {
      expect(transitionIgorState("alert_start", signals)).toBe("alert_start");
    }
  );

  it("interrupts the alert for a failure", () => {
    expect(transitionIgorState("alert_start", { failed: true })).toBe("failed");
  });

  it("interrupts the alert for a pending approval", () => {
    expect(transitionIgorState("alert_start", { waitingApproval: true })).toBe("waiting_approval");
  });

  it("finishes a failure before lower-priority activity", () => {
    expect(transitionIgorState("failed", { completed: true })).toBe("failed");
  });

  it("finishes a celebration before lower-priority activity", () => {
    expect(transitionIgorState("done_celebrate", { reviewing: true })).toBe("done_celebrate");
  });

  it("finishes a greeting after its event pulse ends", () => {
    expect(transitionIgorState("greeting_wave", {})).toBe("greeting_wave");
  });

  it("interrupts a greeting when higher-priority activity begins", () => {
    expect(transitionIgorState("greeting_wave", { activeWorkers: 2 })).toBe("working_overdrive");
  });

  it("lets a new failure interrupt celebration", () => {
    expect(transitionIgorState("done_celebrate", { failed: true })).toBe("failed");
  });
});

describe("nextIgorState", () => {
  const alertEndCases: [IgorSignals, IgorState][] = [
    [{ activeWorkers: 1 }, "working_typing"],
    [{ activeWorkers: 2 }, "working_overdrive"],
    [{ reviewing: true, activeWorkers: 1 }, "reviewing"],
    [{ waitingApproval: true, activeWorkers: 1 }, "waiting_approval"],
    [{ thinking: true, greeting: true }, "thinking"],
    [{ failed: true, completed: true, greeting: true }, "idle"]
  ];

  it.each(alertEndCases)("resolves the latest live signals %j after the alert as %s", (signals, state) => {
    expect(nextIgorState("alert_start", signals)).toBe(state);
  });

  it.each(["failed", "done_celebrate", "greeting_wave"] as const)("returns to idle after %s", (state) => {
    const nextState = nextIgorState(state, { failed: true, completed: true, greeting: true });
    expect(nextState).toBe("idle");
    expect(transitionIgorState(nextState, {})).toBe("idle");
  });

  it("keeps a looping state on an unexpected end", () => {
    expect(nextIgorState("reviewing", {})).toBe("reviewing");
  });
});

it("resumes an already running worker without another startup alert after a result", () => {
  expect(nextIgorState("done_celebrate", { activeWorkers: 1 })).toBe("working_typing");
  expect(nextIgorState("failed", { activeWorkers: 2 })).toBe("working_overdrive");
});
