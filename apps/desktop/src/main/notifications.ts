import fs from "node:fs";
import path from "node:path";
import {
  NotificationPrefsSchema, NotificationRequestSchema,
  type NotificationKind, type NotificationPrefs, type NotificationTarget
} from "@acp/shared";

export interface NotificationAdapter {
  isSupported(): boolean;
  show(content: { title: string; body: string }, onClick: () => void): void;
}

export const NOTIFICATION_TITLES: Record<NotificationKind, string> = {
  ready: "Ready to review",
  failed: "Task failed",
  waiting: "Waiting for you",
  spec: "Spec ready to approve"
};
export const TEST_NOTIFICATION_TITLE = "Test notification";
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  enabled: true, ready: true, failed: true, waiting: true, spec: true
};

const DEDUP_MS = 10_000;

function isSafeToken(token: string): boolean {
  return token.length > 0 && !/[@=]/.test(token) && !/(?:AKIA|ASIA)[0-9A-Z]{16}/.test(token);
}

export function cleanName(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return firstLine
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .split(/\s+/)
    .filter(token => token.length <= 24 && !/[\/\\]/.test(token) && isSafeToken(token))
    .join(" ")
    .slice(0, 60)
    .trim() || "Untitled";
}

export function cleanProjectName(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return firstLine
    .replace(/[\/\\\u0000-\u001f\u007f]/g, "")
    .split(/\s+/)
    .filter(isSafeToken)
    .join(" ")
    .slice(0, 60)
    .trim() || "Untitled";
}

function loadPrefs(file: string): NotificationPrefs {
  try {
    const saved = NotificationPrefsSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (saved.success) return saved.data;
  } catch {
    // Missing, unreadable or malformed preferences use the defaults.
  }
  return { ...DEFAULT_NOTIFICATION_PREFS };
}

interface NotificationOptions {
  adapter: NotificationAdapter;
  prefsFile: string;
  now?: () => number;
  isFocused: () => boolean;
  onClick: (target: NotificationTarget) => void;
}

export function createNotifications({ adapter, prefsFile, now = Date.now, isFocused, onClick }: NotificationOptions) {
  let prefs = loadPrefs(prefsFile);
  const recent = new Map<string, number>();

  return {
    getPrefs(): NotificationPrefs {
      return { ...prefs };
    },
    setPrefs(raw: unknown): NotificationPrefs {
      const next = NotificationPrefsSchema.parse(raw);
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
      fs.writeFileSync(prefsFile, JSON.stringify(next));
      prefs = next;
      return { ...prefs };
    },
    notify(raw: unknown): void {
      const req = NotificationRequestSchema.parse(raw);
      if (!adapter.isSupported() || !prefs.enabled || !prefs[req.kind] || isFocused()) return;

      const time = now();
      for (const [key, sentAt] of recent) {
        if (time - sentAt >= DEDUP_MS) recent.delete(key);
      }
      const key = req.targetId + ":" + req.kind;
      if (recent.has(key)) return;

      const { workspaceId, view, targetId } = req;
      adapter.show({
        title: NOTIFICATION_TITLES[req.kind],
        body: cleanProjectName(req.project) + ": " + cleanName(req.name)
      }, () => onClick({ workspaceId, view, targetId }));
      recent.set(key, time);
    },
    test(): void {
      if (!adapter.isSupported()) return;
      adapter.show({ title: TEST_NOTIFICATION_TITLE, body: "Notifications are working." }, () => {});
    }
  };
}
