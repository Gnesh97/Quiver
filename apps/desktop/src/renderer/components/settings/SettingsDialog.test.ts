import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog";

// Radix portals render only on the client. Keep the real tabs for server rendering.
vi.mock("@/components/ui/dialog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/dialog")>(),
  DialogContent: ({ children, className }: { children: ReactNode; className?: string }) =>
    createElement("div", { role: "dialog", className }, children)
}));

function render(tab: string, skillsWaiting = 0) {
  return renderToStaticMarkup(createElement(SettingsDialog, {
    open: true, onOpenChange: vi.fn(), tab, workspace: undefined, error: null,
    syncing: false, onSync: vi.fn(), providers: [{
      membershipId: "primary", label: "Claude", adapter: "claude-code", healthStatus: "healthy", enabled: true,
      priority: 1, activeRuns: 0, concurrencyLimit: 1, windowLimit: 10, windowCount: 4,
      windowStartedAt: null, cooldownUntil: null, lastError: null, lastHealthCheckAt: null,
      manualResetAt: null, quota: []
    }], checking: false,
    onCheckHealth: vi.fn(), onResetCooldown: vi.fn(), connected: true,
    serviceOutdated: false, notes: null, usage: null, skills: "Skill manager", skillsWaiting
  }));
}

it("caps the larger settings dialog at both viewport sizes", () => {
  const classes = render("accounts").match(/role="dialog" class="([^"]+)"/)?.[1]?.split(" ");
  expect(classes).toEqual(expect.arrayContaining([
    "w-[920px]", "max-w-[90vw]", "sm:max-w-[90vw]", "h-[660px]", "max-h-[85vh]"
  ]));
});

it("fades active panels and scales the quota fill from the left", () => {
  const html = render("accounts");
  expect(html).toMatch(/role="tabpanel"[^>]*q-tab-fade/);
  expect(html).toMatch(/role="progressbar"[^>]*aria-valuenow="40"[^>]*><div[^>]*origin-left[^>]*transform:scaleX\(0.4\)/);
  expect(html).not.toContain("transition-[width]");
});

it("shows the approval count between Notes and Usage & routing", () => {
  const html = render("accounts", 2);
  expect(html).toMatch(/Notes.*Skills.*2 to approve.*Usage &amp; routing/);
  expect(html).not.toContain("Skill manager");
});

it("renders the manager in the scrollable Skills panel without a zero count", () => {
  const html = render("skills");
  expect(html).toContain("Add, allow and manage the skills your agents can use.");
  expect(html).toMatch(/role="tabpanel"[^>]*overflow-y-auto[^>]*>Skill manager/);
  expect(html).not.toContain("to approve");
});
