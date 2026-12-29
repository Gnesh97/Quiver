import { describe, expect, it } from "vitest";
import {
  resolveTransition,
  SPRING_TAB,
  SURFACE_VARIANTS,
  TRANSITION_ACCORDION,
  TRANSITION_MICRO,
  TRANSITION_SURFACE
} from "./motion";

describe("motion tokens", () => {
  it("keeps all fixed UI durations at or under 250ms", () => {
    expect(TRANSITION_MICRO.duration).toBeLessThanOrEqual(0.25);
    expect(TRANSITION_SURFACE.duration).toBeLessThanOrEqual(0.25);
    expect(TRANSITION_ACCORDION.duration).toBeLessThanOrEqual(0.25);
  });

  it("never enters or exits from scale(0)", () => {
    expect(SURFACE_VARIANTS.initial.scale).toBeGreaterThanOrEqual(0.95);
    expect(SURFACE_VARIANTS.exit.scale).toBeGreaterThanOrEqual(0.95);
    expect(SURFACE_VARIANTS.animate.scale).toBe(1);
  });

  it("defines a tight non-bouncy tab spring", () => {
    expect(SPRING_TAB).toEqual({ type: "spring", stiffness: 520, damping: 38, mass: 0.8 });
  });

  it("collapses transitions to zero duration when reduced motion is requested", () => {
    expect(resolveTransition(SPRING_TAB, true)).toEqual({ duration: 0 });
    expect(resolveTransition(TRANSITION_SURFACE, true)).toEqual({ duration: 0 });
    expect(resolveTransition(TRANSITION_SURFACE, false)).toBe(TRANSITION_SURFACE);
    expect(resolveTransition(SPRING_TAB, false)).toBe(SPRING_TAB);
  });
});
