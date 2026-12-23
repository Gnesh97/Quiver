export interface LogLine {
  offset: number;
  stream: string;
  line: string;
}

export function mergeOffsetLogs(hydrated: LogLine[], live: LogLine[]): LogLine[] {
  const byOffset = new Map<number, LogLine>();
  for (const entry of hydrated) byOffset.set(entry.offset, entry);
  for (const entry of live) byOffset.set(entry.offset, entry);
  return Array.from(byOffset.values()).sort((a, b) => a.offset - b.offset);
}

export function mergeRunLogs(
  logsByRun: Record<string, LogLine[]>,
  runId: string,
  incoming: LogLine[]
): Record<string, LogLine[]> {
  return {
    ...logsByRun,
    [runId]: mergeOffsetLogs(logsByRun[runId] ?? [], incoming)
  };
}
