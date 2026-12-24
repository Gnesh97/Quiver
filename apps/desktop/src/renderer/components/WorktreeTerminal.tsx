import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { DaemonConnection } from "../api";

export interface WorktreeTerminalProps {
  conn: DaemonConnection;
  taskId: string;
}

export function WorktreeTerminal({ conn, taskId }: WorktreeTerminalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setError(null);
    const terminal = new Terminal({ convertEol: true, cursorBlink: true, theme: { background: "#393053", foreground: "#F4F2FA" } });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    fit.fit();

    const socketUrl = new URL(conn.wsUrl);
    socketUrl.pathname = "/ws/terminal";
    socketUrl.search = new URLSearchParams({ taskId, token: conn.token }).toString();
    const socket = new WebSocket(socketUrl.toString());
    socket.binaryType = "arraybuffer";
    let disposed = false;
    socket.onopen = () => {
      if (disposed) return;
      fit.fit();
      socket.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
    };
    socket.onerror = () => {
      if (!disposed) setError("Terminal connection failed");
    };
    socket.onclose = () => {
      if (!disposed) terminal.write("\r\n[terminal disconnected]\r\n");
    };
    socket.onmessage = (event) => {
      if (disposed) return;
      if (typeof event.data === "string") terminal.write(event.data);
      else if (event.data instanceof ArrayBuffer) terminal.write(new Uint8Array(event.data));
    };
    const input = terminal.onData((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "input", data }));
    });
    const observer = new ResizeObserver(() => {
      if (disposed) return;
      fit.fit();
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
    });
    observer.observe(host);
    return () => {
      disposed = true;
      observer.disconnect();
      input.dispose();
      socket.onopen = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
      terminal.dispose();
    };
  }, [conn.wsUrl, conn.token, taskId]);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-background">
      <div className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">Worktree terminal</div>
      {error && <div className="border-b border-failed/40 bg-failed/10 px-3 py-1 text-xs text-failed">{error}</div>}
      <div ref={hostRef} className="min-h-0 flex-1 p-2" />
    </section>
  );
}
