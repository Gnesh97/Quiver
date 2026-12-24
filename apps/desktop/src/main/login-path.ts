import { spawn } from "node:child_process";

const TIMEOUT_MS = 5000;
const MAX_OUTPUT_CHARS = 1024 * 1024;
const MARKED_PATH = /__ACP__(.*?)__ACP__/s;

type Exec = (shell: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

/** Rejects after TIMEOUT_MS or MAX_OUTPUT_CHARS. */
const execShell: Exec = (shell, args, env) =>
  new Promise((resolve, reject) => {
    // Its own session: an interactive shell must not take over a terminal, and its whole group can be killed.
    const child = spawn(shell, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    child.stderr.resume();
    const release = () => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = (reason: string) => {
      // SIGKILL: interactive shells ignore SIGTERM.
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      release();
      reject(new Error(`${shell} ${reason}`));
    };
    const timer = setTimeout(() => abort("timed out"), TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (MARKED_PATH.test(stdout)) {
        // Not waiting for "close": a process the profile started in the background holds the pipe, and must live on.
        release();
        resolve(stdout);
      } else if (stdout.length > MAX_OUTPUT_CHARS) {
        abort("printed too much");
      }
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
  const read = async (flags: string) => {
    try {
      const out = await exec(env.SHELL || "/bin/sh", [flags, 'printf "__ACP__%s__ACP__" "$PATH"'],
        // Keeps oh-my-zsh from asking to update.
        { ...env, DISABLE_AUTO_UPDATE: "true" });
      return MARKED_PATH.exec(out)?.[1] || null;
    } catch (err: unknown) {
      console.warn(`[acp-desktop] could not read PATH from the login shell (${flags}):`, err);
      return null;
    }
  };
  // At the same time: a profile that hangs an interactive shell must not cost a second timeout for the fallback.
  const fallback = read("-lc");
  return (await read("-ilc")) ?? fallback;
}
