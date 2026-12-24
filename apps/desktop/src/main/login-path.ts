import { spawn } from "node:child_process";

const TIMEOUT_MS = 5000;
const MARKED_PATH = /__ACP__(.*?)__ACP__/s;

type Exec = (shell: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

/** Rejects with `timedOut` set after TIMEOUT_MS. */
const execShell: Exec = (shell, args, env) =>
  new Promise((resolve, reject) => {
    // Its own session: an interactive shell must not take over a terminal, and its whole group can be killed.
    const child = spawn(shell, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    child.stderr.resume();
    const timer = setTimeout(() => {
      // SIGKILL: interactive shells ignore SIGTERM.
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      child.stdout.destroy();
      child.stderr.destroy();
      reject(Object.assign(new Error(`${shell} timed out`), { timedOut: true }));
    }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (!MARKED_PATH.test(stdout)) return;
      // Not waiting for "close": a process the profile started in the background holds the pipe, and must live on.
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(stdout);
    });
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${shell} exited with ${code}`));
    });
  });

/** The PATH of the user's login shell, which an app started from the desktop does not get. Null when unknown. */
export async function loginShellPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exec: Exec = execShell): Promise<string | null> {
  if (platform === "win32") return null;
  for (const flags of ["-ilc", "-lc"]) {
    try {
      const out = await exec(env.SHELL || "/bin/sh", [flags, 'printf "__ACP__%s__ACP__" "$PATH"'],
        // Keeps oh-my-zsh from asking to update.
        { ...env, DISABLE_AUTO_UPDATE: "true" });
      return MARKED_PATH.exec(out)?.[1] || null;
    } catch (err: unknown) {
      if (!(err as { timedOut?: boolean }).timedOut) break;
    }
  }
  return null;
}
