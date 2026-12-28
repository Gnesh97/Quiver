import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { AccountLoginWsMessageSchema, type AccountLoginWsMessage } from "@acp/shared";
import { cn } from "@/lib/utils";

interface TerminalViewProps {
  wsUrl: string;
  title?: string;
  protocol?: "raw" | "json";
  onMessage?: (msg: AccountLoginWsMessage) => void;
  onClose?: () => void;
  className?: string;
}

export function TerminalView({ wsUrl, title, protocol = "raw", onMessage, onClose, className }: TerminalViewProps) {
  const onMessageRef = useRef(onMessage);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onMessageRef.current = onMessage;
    onCloseRef.current = onClose;
  }, [onMessage, onClose]);

  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setError(null);
    const terminal = new Terminal({ convertEol: true, cursorBlink: true, theme: { background: "#171717", foreground: "#FAFAFA" } });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    fit.fit();

    const socket = new WebSocket(wsUrl);
    socket.binaryType = "arraybuffer";
    let disposed = false;
    const resize = () => {
      if (disposed) return;
      fit.fit();
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
      }
    };
    socket.onopen = resize;
    socket.onerror = () => {
      if (!disposed) setError("Terminal connection failed");
    };
    socket.onclose = () => {
      if (disposed) return;
      if (protocol === "raw") terminal.write("\r\n[terminal disconnected]\r\n");
      else onCloseRef.current?.();
    };
    socket.onmessage = (event) => {
      if (disposed) return;
      if (protocol === "json") {
        if (typeof event.data !== "string") return;
        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        const result = AccountLoginWsMessageSchema.safeParse(payload);
        if (!result.success) return;
        const msg = result.data;
        if (msg.type === "output") terminal.write(msg.data);
        onMessageRef.current?.(msg);
        return;
      }
      if (typeof event.data === "string") terminal.write(event.data);
      else if (event.data instanceof ArrayBuffer) terminal.write(new Uint8Array(event.data));
    };
    const input = terminal.onData((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "input", data }));
    });
    const observer = new ResizeObserver(resize);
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
  }, [wsUrl, protocol]);

  return (
    <section className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background", className ?? "flex-1")}>
      {title && <div className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">{title}</div>}
      {error && <div className="border-b border-failed/40 bg-failed/10 px-3 py-1 text-xs text-failed">{error}</div>}
      <div ref={hostRef} className="min-h-0 flex-1 p-2" />
    </section>
  );
}
