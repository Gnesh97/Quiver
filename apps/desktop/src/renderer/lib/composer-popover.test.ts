import { expect, it } from "vitest";
import { getOpenPopover, setPopoverOpen } from "./composer-popover";

it("switches immediately and ignores a late close from the previous menu", () => {
  for (const name of ["project", "model", "usage", "files", "branch", "usage"] as const) {
    const previous = getOpenPopover();
    setPopoverOpen(name, true);
    if (previous) setPopoverOpen(previous, false);
    expect(getOpenPopover()).toBe(name);
  }
  setPopoverOpen("usage", false);
  expect(getOpenPopover()).toBeNull();
});
