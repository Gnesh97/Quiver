import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useSkills } from "@/state/useSkills";
import { SkillsView } from "./SkillsView";

vi.mock("@/state/useSkills", () => ({ useSkills: vi.fn() }));

it("puts the filters and actions in a wrapping row without repeating the Skills heading", () => {
  vi.mocked(useSkills).mockReturnValue({
    list: { skills: [], cli: [], warning: null }, failure: null, loading: false, change: vi.fn()
  });
  const html = renderToStaticMarkup(createElement(SkillsView, {
    conn: { baseUrl: "", wsUrl: "", token: "", outdated: false },
    project: undefined, workspaces: [], revision: 0, onRefresh: vi.fn(),
    installs: {
      requests: [], results: {}, downloading: false, upsert: vi.fn(),
      propose: vi.fn(), approve: vi.fn(), dismiss: vi.fn(), close: vi.fn()
    },
    seen: {}, onSeen: vi.fn()
  }));

  expect(html).not.toMatch(/<h[1-6][^>]*>Skills<\/h[1-6]>/);
  expect(html).not.toContain("Instructions that agents open when a task calls for them.");
  const row = html.match(/<div[^>]*aria-label="Skill controls"[^>]*>.*?<\/div><\/div>/)?.[0];
  expect(row).toMatch(/flex-wrap[^>]*><div[^>]*aria-label="Show"[^>]*>.*>All<.*>In Quiver<.*>Detected</);
  expect(row).toMatch(/<\/div><input[^>]*aria-label="Search skills"[^>]*><div[^>]*ml-auto[^>]*>.*>Refresh<\/button>.*>Add skill</);
});
