import { useCallback, useEffect, useRef, useState } from "react";
import { TASK_PROFILES } from "@acp/shared";
import type { ChatMessage, CreateMemoryInput } from "@acp/shared";
import { daemonApi } from "./api";
import { ChatSidebar, type SidebarMode } from "./components/ChatSidebar";
import { CommandPalette } from "./components/CommandPalette";
import { DiffViewer } from "./components/DiffViewer";
import { DryRunCard } from "./components/DryRunCard";
import { EvidenceBundlePanel } from "./components/EvidenceBundlePanel";
import { InboxPanel } from "./components/InboxPanel";
import { LeadChatPanel } from "./components/LeadChatPanel";
import { MemoryPanel } from "./components/MemoryPanel";
import { SetupWizard } from "./components/SetupWizard";
import { SpecPanel } from "./components/SpecPanel";
import { TaskSidebar } from "./components/TaskSidebar";
import { TitleBar } from "./components/shell/TitleBar";
import { TopBar } from "./components/TopBar";
import { WorktreeTerminal } from "./components/WorktreeTerminal";
import { useChatStore } from "./state/useChats";
import { useDaemon } from "./state/useDaemon";

const noMessages: ChatMessage[] = [];

export function App() {
    const logPreRef = useRef<HTMLPreElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("chats");
  const chatStore = useChatStore();
  const { selectedChatId, setSelectedChatId, messagesByChat, streamingByChat, draftByChat, setDraftByChat } = chatStore;
  const onTaskChange = useCallback(() => {
    setTerminalOpen(false);
    stickToBottomRef.current = true;
  }, []);
  const onNoWorkspace = useCallback(() => {
    setPaletteOpen(false);
    setWizardOpen(true);
  }, []);
  const {
    conn, workspaces, tasks, providers, inboxItems, resolvingInboxId, verifyingTaskId, selectedWs, selectedTaskId, profile, prompt, setPrompt, logsByRun, preview, previewing, syncingConfig, starting, steering, submittingComment, instruction, setInstruction, error, setError, memory, memoryFilter, setMemoryFilter, specs, resolutionsBySpec, setResolutionsBySpec, enqueuingTaskId, workspaceChats, activeChat, activeTask, activeDetail, detailRuns, runIds, canOpenWorktree, canVerify, canStart, input, selectTask, invalidatePreview, selectWorkspace, selectProfile, handleNewChat, handleChatTurn, handleUpdateChat, handleStopChat, handleMemoryWrite, handleAddWorkspace, handleSyncConfig, handleCheckHealth, handleResetCooldown, handlePreview, handleStartTask, handleWizardPreview, handleStopTask, handleSteerTask, handleCreateComment, handleResolveComment, handleResolveInbox, handleVerifyTask, handleCreateSpec, handleApproveSpec, handleEnqueueMerge, handleOpenVsCode, notices, latestRun
  } = useDaemon(chatStore, { onTaskChange, onNoWorkspace });

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!wizardOpen) setPaletteOpen((prev) => !prev);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [wizardOpen]);

  function toggleTerminal() {
    if (canOpenWorktree) setTerminalOpen((prev) => !prev);
  }

  const logText = runIds.map((runId, index) => {
    const run = detailRuns?.find((entry) => entry.id === runId);
    const meta = [run?.membershipId ?? run?.provider ?? runId, run?.model, run?.effort].filter(Boolean).join(" · ");
    const header = `--- ${run?.handoffFromRunId ? "Handoff → " : ""}Run ${index + 1} (${meta}) ---`;
    return [header, ...(logsByRun[runId] ?? []).map((entry) => `[${entry.stream}] ${entry.line}`)].join("\n");
  }).join("\n\n");

  useEffect(() => {
    const el = logPreRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [logText, selectedTaskId, sidebarMode]);

  return (
    <div className="flex h-screen flex-col bg-zinc-950 font-sans text-sm text-zinc-200">
      <TitleBar onOpenPalette={() => setPaletteOpen(true)} />
      <TopBar
        workspaces={workspaces}
        selectedWorkspaceId={selectedWs}
        providers={providers}
        syncingConfig={syncingConfig}
        onSelectWorkspace={selectWorkspace}
        onAddWorkspace={handleAddWorkspace}
        onSyncConfig={handleSyncConfig}
        onOpenPalette={() => setPaletteOpen(true)}
        onCheckHealth={handleCheckHealth}
        onResetCooldown={handleResetCooldown}
      />
      {conn?.outdated && (
        <div role="status" className="mx-3 mt-2 rounded border border-amber-700 bg-amber-950 px-3 py-2 text-amber-200">
          The background service is from another version of the app. When running tasks are finished, open Settings, choose Stop background service and quit, then start the app again.
        </div>
      )}
      {error && (
        <div role="alert" className="mx-3 mt-2 flex items-center gap-2 rounded border border-rose-700 bg-rose-950 px-3 py-2 text-rose-200">
          <span className="flex-1 break-all">{error}</span>
          <button onClick={() => setError(null)} aria-label="Dismiss error" className="text-rose-300 hover:text-white">Dismiss</button>
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,5fr)_minmax(0,4fr)]">
        <div className="flex min-h-0 min-w-0 flex-col [&>aside]:flex-1">
          {inboxItems.length > 0 && (
            <InboxPanel items={inboxItems} resolvingId={resolvingInboxId}
              onResolve={handleResolveInbox} onSelectTask={selectTask} />
          )}
          <ChatSidebar mode={sidebarMode} onModeChange={setSidebarMode} canCreate={Boolean(conn && selectedWs)}
            chats={workspaceChats} selectedChatId={selectedChatId} tasks={tasks} selectedTaskId={selectedTaskId}
            onNewChat={handleNewChat} onSelectChat={setSelectedChatId} onSelectTask={selectTask}>
            <TaskSidebar tasks={tasks} selectedTaskId={selectedTaskId} onSelectTask={selectTask} />
          </ChatSidebar>
        </div>
        <main className="flex min-h-0 min-w-0 flex-col gap-3 border-r border-zinc-800 p-3">
          {/* Stays mounted so a typed request and resolutions survive a mode switch. */}
          <div className={sidebarMode === "specs" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <SpecPanel key={selectedWs} specs={specs.filter((spec) => spec.workspaceId === selectedWs)}
              canCreate={Boolean(conn && selectedWs)} onCreate={handleCreateSpec} onApprove={handleApproveSpec}
              inputsBySpec={resolutionsBySpec}
              onInput={(specId, id, text) => setResolutionsBySpec((prev) => ({ ...prev, [specId]: { ...prev[specId], [id]: text } }))} />
          </div>
          {sidebarMode === "specs" ? null : sidebarMode === "chats" ? (
            activeChat && conn ? (
              <LeadChatPanel
                key={activeChat.id}
                session={activeChat}
                draft={draftByChat[activeChat.id] ?? ""}
                onDraftChange={(update) => setDraftByChat((prev) => ({ ...prev, [activeChat.id]: update(prev[activeChat.id] ?? "") }))}
                messages={messagesByChat[activeChat.id] ?? noMessages}
                tasks={tasks}
                providers={providers}
                streamingText={streamingByChat[activeChat.id] ?? ""}
                selectedTaskId={selectedTaskId}
                onSend={(content) => handleChatTurn(() => daemonApi.sendChatMessage(conn, activeChat.id, content))}
                onStop={() => handleStopChat(activeChat.id)}
                onUpdateSession={(patch) => handleUpdateChat(activeChat.id, patch)}
                onSelectTask={selectTask}
                onSummarizeTask={(taskId) => void handleChatTurn(() => daemonApi.summarizeTaskInChat(conn, activeChat.id, taskId))}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded border border-dashed border-zinc-800 text-zinc-400">
                <p>Select a chat or start a new one.</p>
                <button disabled={!conn || !selectedWs} onClick={handleNewChat}
                  className="rounded border border-cyan-700 bg-cyan-950 px-3 py-1.5 text-cyan-100 hover:bg-cyan-900 disabled:opacity-40">
                  + New Chat
                </button>
              </div>
            )
          ) : (<>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Task profile">
            {Object.values(TASK_PROFILES).map((preset) => (
              <button
                key={preset.id}
                title={preset.description}
                aria-pressed={profile === preset.id}
                onClick={() => selectProfile(preset.id)}
                className={`rounded border px-2 py-1 text-xs ${profile === preset.id ? "border-cyan-700 bg-cyan-950 text-cyan-100" : "border-zinc-700 text-zinc-400 hover:bg-zinc-800"}`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <textarea
            aria-label="Task prompt"
            className="min-h-20 resize-y rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
            placeholder="Describe the task for the isolated worktree..."
            value={prompt}
            onChange={(e) => { setPrompt(e.target.value); invalidatePreview(); }}
          />
          <div className="flex gap-2">
            <button disabled={!canStart} onClick={handlePreview}
              className="rounded border border-zinc-700 px-3 py-1.5 hover:bg-zinc-800 disabled:opacity-40">
              {previewing ? "Previewing..." : "Preview"}
            </button>
            <button disabled={!canStart} onClick={() => handleStartTask()}
              className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-40">
              {starting ? "Starting..." : "Run"}
            </button>
            <button disabled={activeTask?.status !== "running" && activeTask?.status !== "queued" && !activeTask?.mergeQueuedAt} onClick={handleStopTask}
              className="ml-auto rounded bg-rose-700 px-3 py-1.5 font-medium hover:bg-rose-600 disabled:opacity-40">
              Stop
            </button>
          </div>
          {preview && (
            <div className="max-h-[45%] shrink-0 overflow-auto">
              <DryRunCard
                key={preview.revision}
                preview={preview.result}
                starting={starting}
                onCancel={invalidatePreview}
                onConfirm={(override) => handleStartTask({
                  ...preview.input,
                  membershipId: preview.result.selectedMembershipId ?? undefined,
                  ...(override ? { override } : {})
                })}
              />
            </div>
          )}
          <section className="flex min-h-0 flex-1 flex-col rounded border border-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2 text-xs">
              <h2 className="font-medium text-zinc-400">Live Log</h2>
              {latestRun && (
                <span className="font-mono text-zinc-300">
                  {[latestRun.membershipId ?? latestRun.provider, latestRun.model ?? "default", latestRun.effort].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
            <pre
              ref={logPreRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }}
              className="flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-zinc-200"
            >
              {logText || "No logs yet."}
            </pre>
          </section>
          {activeTask?.status === "running" && (
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void handleSteerTask(); }}>
              <input
                className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 px-3 py-2"
                aria-label="Steering instruction"
                placeholder="Steer the running task..."
                value={instruction}
                maxLength={4000}
                onChange={(event) => setInstruction(event.target.value)}
              />
              <button type="submit" disabled={steering || !instruction.trim()}
                className="rounded border border-cyan-700 bg-cyan-950 px-3 py-2 font-medium text-cyan-100 disabled:opacity-40">
                {steering ? "Steering..." : "Steer"}
              </button>
            </form>
          )}
          </>)}
        </main>
        <aside className="flex min-h-0 min-w-0 flex-col gap-3 p-3" aria-label="Worktree">
          {notices.length > 0 && (
            <section aria-label="Task notices" className="max-h-40 shrink-0 space-y-2 overflow-auto rounded border border-amber-700 bg-amber-950 p-2 text-xs text-amber-200">
              {notices.map(({ id, text }) => <p key={id} className="whitespace-pre-wrap break-words">{text}</p>)}
            </section>
          )}
          <DiffViewer
            key={selectedTaskId}
            diff={activeDetail?.diff ?? ""}
            canOpenWorktree={canOpenWorktree}
            terminalOpen={terminalOpen && canOpenWorktree}
            comments={activeDetail?.comments ?? []}
            canComment={Boolean(canOpenWorktree && activeTask && activeTask.status !== "running")}
            submittingComment={submittingComment}
            onOpenVsCode={handleOpenVsCode}
            onToggleTerminal={toggleTerminal}
            onCreateComment={handleCreateComment}
            onResolveComment={handleResolveComment}
          />
          {selectedTaskId && (
            <EvidenceBundlePanel artifacts={activeDetail?.artifacts ?? []} canVerify={canVerify}
              verifying={verifyingTaskId === selectedTaskId || activeTask?.status === "verifying"}
              onVerify={handleVerifyTask}
              canEnqueueMerge={Boolean(activeTask?.status === "ready_to_merge" && activeTask.worktreePath && !activeTask.mergeQueuedAt)}
              mergeBlocker={activeDetail?.mergeBlocker ?? null}
              enqueuing={enqueuingTaskId === selectedTaskId} onEnqueueMerge={handleEnqueueMerge} />
          )}
          {selectedWs && (
            <MemoryPanel
              key={selectedWs}
              items={memory.workspaceId === selectedWs ? memory.items : []}
              filter={memoryFilter}
              onFilterChange={setMemoryFilter}
              onAdd={(body) => handleMemoryWrite((c) => daemonApi.addMemory(c, selectedWs, body))}
              onSupersede={(id, body: CreateMemoryInput) => handleMemoryWrite((c) => daemonApi.supersedeMemory(c, id, body))}
            />
          )}
          {terminalOpen && conn && selectedTaskId && canOpenWorktree && (
            <div className="flex h-2/5 min-h-0 shrink-0">
              <WorktreeTerminal conn={conn} taskId={selectedTaskId} />
            </div>
          )}
        </aside>
      </div>
      {wizardOpen && (
        <SetupWizard
          providers={providers}
          workspaces={workspaces}
          workspaceId={selectedWs}
          tasks={tasks}
          detail={activeDetail}
          error={error}
          starting={starting}
          onClearError={() => setError(null)}
          onCheckHealth={handleCheckHealth}
          onAddWorkspace={handleAddWorkspace}
          onPreview={handleWizardPreview}
          onStart={handleStartTask}
          onClose={() => setWizardOpen(false)}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          workspaces={workspaces}
          onSelectWorkspace={selectWorkspace}
          onSelectProfile={selectProfile}
          onOpenVsCode={handleOpenVsCode}
          onToggleTerminal={toggleTerminal}
          onCheckHealth={handleCheckHealth}
          canOpenWorktree={canOpenWorktree}
          onClose={() => setPaletteOpen(false)}
        />
      )}
    </div>
  );
}
