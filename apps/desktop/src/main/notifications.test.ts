import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationKind, NotificationRequest, NotificationTarget } from "@acp/shared";
import { cleanName, cleanProjectName, createNotifications, type NotificationAdapter } from "./notifications.js";

const request: NotificationRequest = {
  workspaceId: "workspace-1", view: "task", targetId: "task-1", kind: "ready",
  project: "Dashboard", name: "Review changes"
};
const defaults = { enabled: true, ready: true, failed: true, waiting: true, spec: true };
let dir: string;
let prefsFile: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-notifications-"));
  prefsFile = path.join(dir, "prefs", "notification-prefs.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup({ supported = true, focused = false, now = Date.now } = {}) {
  const show = vi.fn<NotificationAdapter["show"]>();
  const onClick = vi.fn<(target: NotificationTarget) => void>();
  const notifications = createNotifications({
    adapter: { isSupported: () => supported, show },
    prefsFile, now, isFocused: () => focused, onClick
  });
  return { notifications, show, onClick };
}

describe("notifications", () => {
  it("suppresses notifications while focused", () => {
    const { notifications, show } = setup({ focused: true });
    notifications.notify(request);
    expect(show).not.toHaveBeenCalled();
  });

  it("deduplicates by target and kind for exactly ten seconds", () => {
    let time = 0;
    const { notifications, show } = setup({ now: () => time });
    notifications.notify(request);
    time = 9_999;
    notifications.notify(request);
    expect(show).toHaveBeenCalledTimes(1);
    notifications.notify({ ...request, kind: "failed" });
    notifications.notify({ ...request, targetId: "task-2" });
    expect(show).toHaveBeenCalledTimes(3);
    time = 10_000;
    notifications.notify(request);
    expect(show).toHaveBeenCalledTimes(4);
  });

  it.each(["{", '{"enabled":false}'])("recovers defaults from invalid prefs %s", (saved) => {
    fs.mkdirSync(path.dirname(prefsFile));
    fs.writeFileSync(prefsFile, saved);
    expect(setup().notifications.getPrefs()).toEqual(defaults);
  });

  it("copies and persists valid preferences, rejecting invalid input", () => {
    const { notifications } = setup();
    expect(notifications.getPrefs()).toEqual(defaults);
    notifications.getPrefs().ready = false;
    expect(notifications.getPrefs()).toEqual(defaults);
    const saved = { ...defaults, failed: false };
    notifications.setPrefs(saved).failed = true;
    expect(() => notifications.setPrefs({ enabled: false })).toThrow();
    expect(notifications.getPrefs()).toEqual(saved);
    expect(setup().notifications.getPrefs()).toEqual(saved);
    expect(() => notifications.notify({ ...request, title: "custom" })).toThrow();
  });

  it("throws and keeps the previous preferences when the file cannot be written", () => {
    fs.mkdirSync(prefsFile, { recursive: true });
    const { notifications } = setup();
    expect(() => notifications.setPrefs({ ...defaults, enabled: false })).toThrow();
    expect(notifications.getPrefs()).toEqual(defaults);
  });

  it("silences both methods on unsupported platforms", () => {
    const { notifications, show } = setup({ supported: false });
    notifications.notify(request);
    notifications.test();
    expect(show).not.toHaveBeenCalled();
  });

  it("silences disabled notifications but allows a test even while focused", () => {
    const { notifications, show } = setup();
    notifications.setPrefs({ ...defaults, enabled: false });
    notifications.notify(request);
    expect(show).not.toHaveBeenCalled();

    const focused = setup({ focused: true });
    focused.notifications.test();
    expect(focused.show).toHaveBeenCalledWith(
      { title: "Test notification", body: "Notifications are working." }, expect.any(Function)
    );
    focused.show.mock.calls[0]![1]();
    expect(focused.onClick).not.toHaveBeenCalled();
  });

  const titles: Record<NotificationKind, string> = {
    ready: "Ready to review", failed: "Task failed", waiting: "Waiting for you", spec: "Spec ready to approve"
  };
  const kinds = Object.keys(titles) as NotificationKind[];

  it.each(kinds)("filters only %s when its switch is off", (disabled) => {
    const { notifications, show } = setup();
    notifications.setPrefs({ ...defaults, [disabled]: false });
    for (const kind of kinds) notifications.notify({ ...request, kind });
    expect(show.mock.calls.map(([content]) => content.title)).toEqual(
      kinds.filter(kind => kind !== disabled).map(kind => titles[kind])
    );
  });

  it("shows sanitized text and navigates only on click with the exact target", () => {
    const { notifications, show, onClick } = setup();
    notifications.notify({ ...request, project: "my-enterprise-dashboard-app", name: "Review /private\nsecret" });
    expect(show).toHaveBeenCalledWith(
      { title: "Ready to review", body: "my-enterprise-dashboard-app: Review" }, expect.any(Function)
    );
    expect(onClick).not.toHaveBeenCalled();
    show.mock.calls[0]![1]();
    expect(onClick).toHaveBeenCalledWith({ workspaceId: "workspace-1", view: "task", targetId: "task-1" });
  });
});

describe("notification text", () => {
  it("drops sensitive tokens and controls from the first line", () => {
    const text = "Re\u0000view /home/me C:\\work https://example.org me@example.org key=val " +
      "sk-ant-123456789012345678 AKIAIOSFODNN7EXAMPLE ASIAIOSFODNN7EXAMPLE\tchanges\u007f\r\nsecret";
    expect(cleanName(text)).toBe("Review changes");
    expect(cleanName("/private key=val\nignored")).toBe("Untitled");
    expect(cleanName("x".repeat(24))).toBe("x".repeat(24));
    expect(cleanName("word ".repeat(20))).toBe("word ".repeat(12).trim());
  });

  it("redacts sensitive project tokens while keeping long names", () => {
    const sensitive = "dev@example.com token=secret AKIAIOSFODNN7EXAMPLE";
    expect(cleanProjectName("my-enterprise-dashboard-app  " + sensitive + "  UI")).toBe("my-enterprise-dashboard-app UI");
    expect(cleanProjectName(sensitive)).toBe("Untitled");
  });

  it("preserves long project names and strips separators and controls", () => {
    expect(cleanProjectName(" /my-enterprise-\\dashboard\u0001-app\t\nsecret")).toBe("my-enterprise-dashboard-app");
    expect(cleanProjectName("x".repeat(61))).toBe("x".repeat(60));
    expect(cleanProjectName(" /\\\u007f ")).toBe("Untitled");
  });
});
