import { describe, expect, it } from "vitest";
import { buildPrBody, cleanPublicText, prTitle } from "./pr-body.js";

const roots = ["/srv/data/worktrees/ws_1/task_1", "C:\\Users\\Ann Lee\\code\\app"];

describe("pull request text", () => {
  it("lists the checks, the review and the issue it closes", () => {
    const body = buildPrBody({
      task: { prompt: "#7 Say which phase this is\n\nResolve this issue." },
      evidence: {
        checks: [{ name: "test", command: "npm test -- a|b\nc", ok: true, exitCode: 0, outputTail: "secret output", durationMs: 1 }],
        audit: { summary: "Looks fine.", findings: [{ severity: "low", filePath: "src/a.ts", summary: "Name could be clearer." }] }
      },
      issueNumber: 7
    });
    expect(body).toContain("#7 Say which phase this is");
    expect(body).toContain("| test | npm test -- a\\|b c | Passed |");
    expect(body).toContain("Looks fine.");
    expect(body).not.toContain("Partial review");
    expect(body).toContain("- low, src/a.ts: Name could be clearer.");
    expect(body).toMatch(/\nCloses #7\n?$/);
    expect(body).not.toContain("secret output");
    expect(body).not.toContain("Resolve this issue.");
  });

  it("puts the partial review warning before the review summary", () => {
    const body = buildPrBody({
      task: { prompt: "Review the change" },
      evidence: { checks: [], audit: { summary: "Looks fine.", findings: [], partial: true } },
      issueNumber: null
    });
    expect(body).toContain("## Review\n\nPartial review: the reviewer did not see the whole change.\n\nLooks fine.");
  });

  it("leaves out local paths, addresses and tokens", () => {
    const text = cleanPublicText(
      `in /srv/data/worktrees/ws_1/task_1/src/a.ts and C:\\Users\\Ann Lee\\code\\app\\b.ts, c:/users/ann lee/code/app/c.ts, ` +
      `/home/bob/secret.txt, D:\\work\\x.ts, \\\\server\\share\\y, file:///home/bob/z, PATH=/opt/tool/bin. ` +
      `Ask ann@example.com, key sk-abcdefghijklmnopqrstuvwx. See https://github.com/acme/app/pull/1 and src/lib/a.ts`, roots);
    for (const gone of ["/srv", "Ann Lee", "ann lee", "bob", "D:\\work", "server", "/opt", "ann@example.com", "sk-abc"]) expect(text).not.toContain(gone);
    expect(text).toContain("./src/a.ts");
    expect(text).toContain("https://github.com/acme/app/pull/1");
    expect(text).toContain("src/lib/a.ts");
  });

  it("does not let other people's text mention anyone or close another issue", () => {
    const body = buildPrBody({
      task: { prompt: "Thank @octocat, closes #3" },
      evidence: { checks: [], audit: { summary: "@acme/team fixes #4 and resolves GH-5 https://github.com/acme/app/issues/6", findings: [] } },
      issueNumber: null
    });
    expect(body).not.toMatch(/@\w/);
    expect(body).not.toMatch(/(close|fix|resolve)[sd]?:?\s+(\S*#\d|GH-\d|https:\S*\/issues\/\d)/i);
  });

  it("makes the title inert too", () => {
    expect(prTitle({ prompt: "Thank @octocat, closes #3" })).not.toMatch(/@\w|closes #3/);
  });

  it("masks a folder only as a whole path segment", () => {
    expect(cleanPublicText("src/root/x.ts /rootfs ./root", ["/root"])).toBe("src/root/x.ts /rootfs ./root");
    expect(cleanPublicText("cd /root, then /root/a and file:///root.", ["/root"])).not.toContain("/root");
  });

  it("masks a file directly in the home folder", () => {
    expect(cleanPublicText("edit ~/.npmrc or ~\\notes")).toBe("edit [path] or [path]");
    expect(cleanPublicText("a~/b and HEAD~/c")).toBe("a~/b and HEAD~/c");
  });
});
