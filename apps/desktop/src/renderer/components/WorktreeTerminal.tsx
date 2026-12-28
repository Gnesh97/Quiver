import type { DaemonConnection } from "../api";
import { TerminalView } from "./TerminalView";

export interface WorktreeTerminalProps {
  conn: DaemonConnection;
  taskId: string;
}

export function WorktreeTerminal({ conn, taskId }: WorktreeTerminalProps) {
  const url = new URL(conn.wsUrl);
  url.pathname = "/ws/terminal";
  url.search = new URLSearchParams({ taskId, token: conn.token }).toString();
  const socketUrl = url.toString();
  return <TerminalView wsUrl={socketUrl} title="Task terminal" protocol="raw" />;
}
