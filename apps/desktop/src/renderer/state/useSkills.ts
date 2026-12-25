import { useCallback, useEffect, useRef, useState } from "react";
import { daemonApi, type DaemonConnection, type SkillList } from "../api";
import { skillFailure } from "../lib/skills";

const messageOf = (error: unknown) => skillFailure(error instanceof Error ? error.message : String(error));

/** The skills of one project. `revision` changes when the service says that they did. */
export function useSkills(conn: DaemonConnection | null, workspaceId: string, revision: number) {
  const [list, setList] = useState<SkillList | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Only the answer to the newest question counts.
  const asked = useRef(0);

  const reload = useCallback(async () => {
    if (!conn) return;
    const id = ++asked.current;
    setLoading(true);
    try {
      const next = await daemonApi.listSkills(conn, workspaceId || null);
      if (id !== asked.current) return;
      setList(next);
      setFailure(null);
    } catch (error: unknown) {
      if (id === asked.current) setFailure(messageOf(error));
    }
    if (id === asked.current) setLoading(false);
  }, [conn, workspaceId]);

  useEffect(() => {
    void reload();
    return () => { asked.current++; };
  }, [reload, revision]);

  /** Runs a change and shows its outcome. Resolves to what went wrong, or null. */
  const change = useCallback(async (action: () => Promise<unknown>): Promise<string | null> => {
    let problem: string | null = null;
    try {
      await action();
    } catch (error: unknown) {
      problem = messageOf(error);
    }
    await reload();
    return problem;
  }, [reload]);

  return { list, failure, loading, reload, change };
}
