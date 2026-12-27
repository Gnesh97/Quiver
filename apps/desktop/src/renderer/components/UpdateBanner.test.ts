import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UpdateState } from "../../main/update-state";
import { updateStatusText } from "../lib/copy";
import { UpdateNotice } from "./UpdateBanner";

const state = (patch: Partial<UpdateState>): UpdateState =>
  ({ status: "idle", currentVersion: "0.5.1", version: "0.6.0", percent: null, problem: null, autoCheck: true, dismissed: false, ...patch });
const render = (patch: Partial<UpdateState>) => renderToStaticMarkup(createElement(UpdateNotice, { state: state(patch) }));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((match) => match[1]);

describe("UpdateNotice", () => {
  it.each(["idle", "checking", "up-to-date", "error"] as const)("shows nothing while %s", (status) => {
    expect(render({ status, problem: status === "error" ? "check" : null })).toBe("");
  });

  it.each([
    [{ status: "available" }, "Version 0.6.0 is available.", ["Download", "Later"]],
    [{ status: "available", problem: "download" }, "The download of version 0.6.0 did not finish.", ["Download", "Later"]],
    [{ status: "downloading", percent: 42 }, "Downloading version 0.6.0 (42%)", ["Later"]],
    [{ status: "downloaded" }, "Version 0.6.0 is ready.", ["Restart to update", "Later"]],
    [{ status: "downloaded", problem: "stop" }, "Quiver could not restart to update. Try again.", ["Restart to update", "Later"]],
    [{ status: "manual-download" }, "Version 0.6.0 is available.", ["Download update", "Later"]],
    [{ status: "busy-deferred" }, "Finish active work before restarting to update.", ["Restart to update", "Later"]],
    [{ status: "error", problem: "install" }, "The update could not be installed. Close Quiver and open it again.", ["Download update"]],
    [{ status: "downloaded", problem: "blocked" }, "Version 0.6.0 cannot be installed from here.", ["Download update", "Later"]]
  ] as const)("says what %j means", (patch, text, expected) => {
    const html = render(patch);
    expect(html).toContain(text);
    expect(buttons(html)).toEqual(expected);
    expect(html).toContain('role="status"');
    expect(html).not.toContain("autofocus");
  });

  it("stays away for a version the user put off", () => {
    expect(render({ status: "downloaded", dismissed: true })).toBe("");
  });

  it("tells the settings where things stand", () => {
    expect(updateStatusText(state({ status: "idle", version: null }))).toBe("Not checked yet.");
    expect(updateStatusText(state({ status: "checking", version: null }))).toBe("Checking for updates...");
    expect(updateStatusText(state({ status: "up-to-date", version: null }))).toBe("Quiver is up to date.");
    expect(updateStatusText(state({ status: "error", problem: "check", version: null }))).toBe("Could not check for updates. Try again later.");
    expect(updateStatusText(state({ status: "manual-download", problem: "check" }))).toBe("Could not check for updates. Try again later.");
    expect(updateStatusText(state({ status: "downloaded" }))).toBe("Version 0.6.0 is ready.");
  });
});
