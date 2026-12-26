import { useCallback, useEffect, useRef, useState } from "react";
import type { SkillInstallRequest } from "@acp/shared";
import { daemonApi, RequestError, type DaemonConnection } from "../api";
import { mergePending, upsertInstall, type InstallResult, type InstallScope } from "../lib/skill-install";
import { skillFailure } from "../lib/skills";
import { withoutKey } from "./upsert";

const messageOf = (error: unknown) => skillFailure(error instanceof Error ? error.message : String(error));

/** The skills from GitHub that wait for an answer, and what was installed in this window. */
export function useSkillInstalls(conn: DaemonConnection | null, revision: number, onError: (message: string) => void) {
  const [requests, setRequests] = useState<SkillInstallRequest[]>([]);
  const [results, setResults] = useState<Record<string, InstallResult>>({});
  const [downloading, setDownloading] = useState(0);
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const upsert = useCallback((request: SkillInstallRequest) => setRequests((prev) => upsertInstall(prev, request)), []);

  const refresh = useCallback(async () => {
    if (!conn) return;
    const asked = requestsRef.current.map((request) => request.id);
    try {
      const { requests: pending } = await daemonApi.listSkillInstalls(conn);
      setRequests((prev) => mergePending(prev, pending, asked));
    } catch (error: unknown) {
      // A daemon from an older app version may not know this route yet.
      if (!conn.outdated) onErrorRef.current(error instanceof Error ? error.message : String(error));
    }
  }, [conn]);
  useEffect(() => { void refresh(); }, [refresh, revision]);

  /** Downloads a skill to look at. It goes on when the dialog that asked for it is closed. */
  async function propose(url: string, workspaceId: string | null): Promise<{ id: string } | { failure: string }> {
    setDownloading((count) => count + 1);
    try {
      const { request } = await daemonApi.proposeSkill(conn!, url, workspaceId);
      upsert(request);
      return { id: request.id };
    } catch (error: unknown) {
      return { failure: messageOf(error) };
    } finally {
      setDownloading((count) => count - 1);
    }
  }

  /** `exists` asks whether the skill that has the name may be replaced. */
  async function approve(request: SkillInstallRequest, scope: InstallScope, replace: boolean): Promise<{ failure: string; exists: boolean } | null> {
    const { id, name } = request;
    // Known before the service says that it is installed, so that the card stays where it is.
    setResults((prev) => ({ ...prev, [id]: { name, scope, needsCommit: scope === "project" } }));
    try {
      const { request: settled, skill, needsCommit } = await daemonApi.approveSkill(conn!, id, scope, replace);
      setResults((prev) => ({ ...prev, [id]: { name: skill.name, scope, needsCommit } }));
      upsert(settled);
      return null;
    } catch (error: unknown) {
      setResults((prev) => withoutKey(prev, id));
      const exists = error instanceof RequestError && error.exists;
      // It may have been answered in another window.
      if (!exists) void refresh();
      return { failure: messageOf(error), exists };
    }
  }

  async function dismiss(id: string): Promise<string | null> {
    try {
      upsert((await daemonApi.dismissSkill(conn!, id)).request);
      return null;
    } catch (error: unknown) {
      void refresh();
      return messageOf(error);
    }
  }

  /** Closes the card of an installed skill. */
  const close = (id: string) => setResults((prev) => withoutKey(prev, id));

  return { requests, results, downloading: downloading > 0, upsert, propose, approve, dismiss, close };
}

export type SkillInstalls = ReturnType<typeof useSkillInstalls>;
