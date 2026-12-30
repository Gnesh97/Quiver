import { expect, it } from "vitest";
import { clipUrls, manifest, posterUrl } from "./index";

it("keeps the ten clip contracts independent of which renders are installed", () => {
  const loops = ["idle", "thinking", "working_typing", "working_overdrive", "reviewing", "waiting_approval"];
  const shots = ["alert_start", "done_celebrate", "failed", "greeting_wave"];
  expect(Object.keys(manifest).sort()).toEqual([...loops, ...shots].sort());
  for (const [state, clip] of Object.entries(manifest)) {
    const loop = loops.includes(state);
    expect(clip.file).toBe(state + ".webm");
    expect(clip.mode).toBe(loop ? "loop" : "one-shot");
    expect(clip.nextState).toBe(loop ? null : state === "alert_start" ? "live" : "idle");
    expect(clip.durationMs).toBeGreaterThan(0);
  }
  expect(posterUrl).toBeTruthy();
  for (const [file, url] of Object.entries(clipUrls)) {
    expect(file).toMatch(/^[\w-]+\.webm$/);
    expect(url).toBeTruthy();
  }
});
