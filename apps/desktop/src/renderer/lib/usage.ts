import type { ChatUsageReport, TokenUsage } from "@acp/shared";

export function tokenTotal(u: TokenUsage): number {
  return u.inputTokens + u.cachedInputTokens + u.outputTokens;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
}

function usageDetail(usage: TokenUsage, reported: number, count: number, unit: "turns" | "runs"): string {
  if (reported === 0) return "Not reported";
  const detail = `${formatTokens(tokenTotal(usage))} tokens · ${formatTokens(usage.inputTokens)} in, ${formatTokens(usage.cachedInputTokens)} cached, ${formatTokens(usage.outputTokens)} out`;
  return reported < count ? `${detail} · ${reported} of ${count} ${unit} reported` : detail;
}

export function usageSummary({ lead, tasks }: ChatUsageReport) {
  const leadRows = lead ? [{
    id: "lead",
    label: "Lead chat",
    detail: usageDetail(lead.usage, lead.reportedTurns, lead.turns, "turns"),
  }] : [];
  const taskRows = tasks.map((task) => ({
    id: task.taskId,
    label: task.title,
    detail: usageDetail(task.usage, task.reportedRuns, task.runs, "runs"),
  }));
  const leadTotal = lead ? tokenTotal(lead.usage) : 0;
  const total = tasks.reduce((sum, task) => sum + tokenTotal(task.usage), leadTotal);
  return { total, rows: [...leadRows, ...taskRows] };
}
