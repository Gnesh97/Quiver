import type { ChatMessage } from "@acp/shared";

export interface TimestampFormatOptions {
  locale?: string;
  timeZone?: string;
  is24Hour?: boolean;
}

let localZone: string;
let zoneCheckedAt = -Infinity;

function defaultTimeZone(): string {
  const now = Date.now();
  if (Math.abs(now - zoneCheckedAt) >= 1_000) {
    localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    zoneCheckedAt = now;
  }
  return localZone;
}

function createFormatters(locale: string | undefined, timeZone: string, is24Hour?: boolean) {
  const hourCycle = is24Hour === undefined ? undefined : is24Hour ? "h23" : "h12";
  const date = { month: "short", day: "numeric", timeZone } as const;
  return {
    time: new Intl.DateTimeFormat(locale, { timeZone, hourCycle, hour: "2-digit", minute: "2-digit" }),
    date: new Intl.DateTimeFormat(locale, date),
    dateWithYear: new Intl.DateTimeFormat(locale, { ...date, year: "numeric" }),
    year: new Intl.DateTimeFormat(locale, { timeZone, year: "numeric" }),
    full: new Intl.DateTimeFormat(locale, { timeZone, hourCycle, dateStyle: "long", timeStyle: "medium" })
  };
}

const cache = new Map<string, ReturnType<typeof createFormatters>>();

function formatters({ locale, timeZone = defaultTimeZone(), is24Hour }: TimestampFormatOptions = {}) {
  const key = JSON.stringify([locale, timeZone, is24Hour]);
  const cached = cache.get(key);
  if (cached) return cached;
  const result = createFormatters(locale, timeZone, is24Hour);
  cache.set(key, result);
  return result;
}

export function formatMessageTimestamp(input: string | number, nowMs = Date.now(), opts?: TimestampFormatOptions): string {
  const timestamp = new Date(input).getTime();
  if (!Number.isFinite(timestamp) || !Number.isFinite(new Date(nowMs).getTime())) return "";
  const f = formatters(opts);
  const time = f.time.format(timestamp);
  const date = f.dateWithYear.format(timestamp);
  if (date === f.dateWithYear.format(nowMs)) return time;
  const sameYear = f.year.format(timestamp) === f.year.format(nowMs);
  return `${sameYear ? f.date.format(timestamp) : date} ${time}`;
}

export function formatFullTimestamp(input: string | number, opts?: TimestampFormatOptions): string {
  const timestamp = new Date(input).getTime();
  return Number.isFinite(timestamp) ? formatters(opts).full.format(timestamp) : "";
}

function formatSeconds(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (totalSeconds < 3_600) {
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h ${remainingMinutes}m`;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1_000) return "<1s";
  return formatSeconds(Math.round(durationMs / 1_000));
}

export function formatLiveElapsed(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0s";
  return formatSeconds(Math.max(0, Math.floor(durationMs / 1_000)));
}

type MessageTime = Pick<ChatMessage, "role" | "createdAt">;

export function previousUserMessage(messages: readonly MessageTime[], assistantIndex: number): MessageTime | null {
  const previous = messages[assistantIndex - 1];
  return previous?.role === "user" ? previous : null;
}

export function deriveReplyDurationMs(messages: readonly MessageTime[], assistantIndex: number): number | null {
  const assistant = messages[assistantIndex];
  if (assistant?.role !== "assistant") return null;
  const user = previousUserMessage(messages, assistantIndex);
  if (!user) return null;
  const duration = Date.parse(assistant.createdAt) - Date.parse(user.createdAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}
