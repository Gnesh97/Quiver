import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";

type PopoverName = "model" | "project" | "branch" | "files" | "usage";
let openPopover: PopoverName | null = null;
const listeners = new Set<() => void>();

export function getOpenPopover() {
  return openPopover;
}

export function setPopoverOpen(name: PopoverName, open: boolean) {
  if (open === (openPopover === name)) return;
  openPopover = open ? name : null;
  listeners.forEach(listener => listener());
}

export function openComposerPopoverNextFrame(name: PopoverName) {
  requestAnimationFrame(() => setPopoverOpen(name, true));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useComposerPopover(name: PopoverName, enabled = true) {
  const open = useSyncExternalStore(subscribe, () => enabled && openPopover === name, () => false);
  const onOpenChange = useCallback((next: boolean) => setPopoverOpen(name, next), [name]);
  useLayoutEffect(() => {
    if (enabled) return () => onOpenChange(false);
  }, [enabled, onOpenChange]);
  return [open, onOpenChange] as const;
}
