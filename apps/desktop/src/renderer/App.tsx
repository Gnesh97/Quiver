import { useEffect, useRef, useState } from "react";
import type { Task, Workspace, WsServerMessage } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "./api";

export function App() {
  const [conn, setConn] = useState<DaemonConnection | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedWs, setSelectedWs] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const selectedTaskIdRef = useRef<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [logs, setLogs] = useState<string[]>([]);
  const [diff, setDiff] = useState("");
  const [error, setError] = useState<string | null>(null);

  selectedTaskIdRef.current = selectedTaskId;
  const activeTask = tasks.find((t) => t.id === selectedTaskId);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    window.acpBridge
      .getDaemonConnection()
      .then(async (c) => {
        if (cancelled) return;
        setConn(c);
        const [{ workspaces: wsList }, { tasks: taskList }] = await Promise.all([
          daemonApi.listWorkspaces(c),
          daemonApi.listTasks(c)
        ]);
        if (cancelled) return;
        setWorkspaces(wsList);
        setTasks(taskList);
        if (wsList[0]) setSelectedWs(wsList[0].id);
        if (taskList[0]) setSelectedTaskId(taskList[0].id);

        ws = new WebSocket(c.wsUrl);
        ws.onerror = () => {
          if (!cancelled) setError("WebSocket connection to daemon failed");
        };
        ws.onmessage = (evt) => {
          const msg = JSON.parse(String(evt.data)) as WsServerMessage;
          if (msg.kind === "task.updated") {
            setTasks((prev) => [msg.task, ...prev.filter((t) => t.id !== msg.task.id)]);
          } else if (msg.kind === "run.chunk" && msg.taskId === selectedTaskIdRef.current) {
            setLogs((prev) => [...prev, `[${msg.stream}] ${msg.line}`]);
          }
        };
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
      ws?.close();
    };
  }, []);

  useEffect(() => {
    if (!conn || !selectedTaskId) return;
    let cancelled = false;
    daemonApi
      .getTaskDetail(conn, selectedTaskId)
      .then(async (detail) => {
        if (cancelled) return;
        setDiff(detail.diff);
        const latestRun = detail.runs.at(-1);
        if (latestRun) {
          const runLogs = await daemonApi.getRunLogs(conn, latestRun.id);
          if (!cancelled) setLogs(runLogs.entries.map((e) => `[${e.stream}] ${e.line}`));
        } else {
          setLogs([]);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [conn, selectedTaskId]);

  useEffect(() => {
    if (!conn || !selectedTaskId || !activeTask?.status) return;
    let cancelled = false;
    daemonApi
      .getTaskDetail(conn, selectedTaskId)
      .then((detail) => {
        if (!cancelled) setDiff(detail.diff);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [conn, selectedTaskId, activeTask?.status]);

  async function handleAddWorkspace() {
    if (!conn) return;
    const folder = await window.acpBridge.selectFolder();
    if (!folder) return;
    const name = folder.split(/[\\/]/).filter(Boolean).at(-1) ?? "workspace";
    const created = await daemonApi.createWorkspace(conn, { name, rootPath: folder });
    setWorkspaces((prev) => [created, ...prev]);
    setSelectedWs(created.id);
  }

  async function handleStartTask() {
    if (!conn || !selectedWs || !prompt.trim()) return;
    setError(null);
    setLogs([]);
    try {
      const { task } = await daemonApi.createTask(conn, { workspaceId: selectedWs, prompt: prompt.trim() });
      selectedTaskIdRef.current = task.id;
      setTasks((prev) => (prev.some((t) => t.id === task.id) ? prev : [task, ...prev]));
      setSelectedTaskId(task.id);
      setPrompt("");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleStopTask() {
    if (!conn || !selectedTaskId) return;
    await daemonApi.stopTask(conn, selectedTaskId);
  }

  return (
    <div className="flex h-screen flex-col p-4 gap-3 font-sans text-sm">
      <header className="flex items-center gap-2 border-b border-zinc-800 pb-3">
        <select
          className="rounded bg-zinc-900 px-2 py-1 border border-zinc-700"
          value={selectedWs}
          onChange={(e) => setSelectedWs(e.target.value)}
        >
          <option value="">Select workspace...</option>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>{w.name} ({w.rootPath})</option>
          ))}
        </select>
        <button className="rounded bg-zinc-800 px-3 py-1 hover:bg-zinc-700" onClick={handleAddWorkspace}>
          Add Repo
        </button>
        <input
          className="flex-1 rounded bg-zinc-900 px-3 py-1 border border-zinc-700"
          placeholder="Prompt for codex-cli in isolated worktree..."
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <button className="rounded bg-emerald-600 px-3 py-1 font-medium hover:bg-emerald-500" onClick={handleStartTask}>
          Run
        </button>
        <button
          className="rounded bg-rose-700 px-3 py-1 font-medium disabled:opacity-40"
          disabled={activeTask?.status !== "running"}
          onClick={handleStopTask}
        >
          Stop
        </button>
      </header>

      {error && <div className="rounded bg-rose-950 border border-rose-700 px-3 py-2 text-rose-200">{error}</div>}

      <div className="grid flex-1 grid-cols-12 gap-3 min-h-0">
        <aside className="col-span-3 overflow-y-auto rounded border border-zinc-800 p-2 space-y-1">
          {tasks.map((t) => (
            <button
              key={t.id}
              onClick={() => setSelectedTaskId(t.id)}
              className={`w-full text-left rounded p-2 ${t.id === selectedTaskId ? "bg-zinc-800" : "hover:bg-zinc-900"}`}
            >
              <div className="font-mono text-xs text-zinc-400">{t.status} · {t.id}</div>
              <div className="truncate">{t.prompt}</div>
            </button>
          ))}
        </aside>

        <section className="col-span-5 flex flex-col rounded border border-zinc-800 p-2 min-h-0">
          <div className="mb-1 text-xs uppercase tracking-wide text-zinc-400">Live Log</div>
          <pre className="flex-1 overflow-auto font-mono text-xs whitespace-pre-wrap text-zinc-200">
            {logs.join("\n") || "No logs yet."}
          </pre>
        </section>

        <section className="col-span-4 flex flex-col rounded border border-zinc-800 p-2 min-h-0">
          <div className="mb-1 text-xs uppercase tracking-wide text-zinc-400">Raw Git Diff</div>
          <pre className="flex-1 overflow-auto font-mono text-xs whitespace-pre-wrap text-emerald-300">
            {diff || "No diff yet."}
          </pre>
        </section>
      </div>
    </div>
  );
}
