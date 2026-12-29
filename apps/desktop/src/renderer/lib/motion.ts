export const EASE_UI = [0.2, 0, 0, 1] as const;
export const EASE_OUT = [0.23, 1, 0.32, 1] as const;
export const EASE_PANEL = [0.32, 0.72, 0, 1] as const;

export const TRANSITION_MICRO = { duration: 0.12, ease: EASE_UI } as const;
export const TRANSITION_SURFACE = { duration: 0.15, ease: EASE_UI } as const;
export const TRANSITION_ACCORDION = { duration: 0.18, ease: EASE_UI } as const;

export const SPRING_TAB = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.8
} as const;

export const SURFACE_VARIANTS = {
  initial: { opacity: 0, scale: 0.97, y: 4 },
  animate: { opacity: 1, scale: 1, y: 0 },
  exit: { opacity: 0, scale: 0.97, y: 4 }
} as const;

export function resolveTransition<T extends object>(transition: T, reduced: boolean): T | { duration: 0 } {
  return reduced ? { duration: 0 } : transition;
}
