import type { Context, Hono } from "hono";
import {
  ImportSkillInputSchema,
  SaveSkillInputSchema,
  SetSkillEnabledInputSchema,
  SkillChoiceInputSchema,
  SkillScopeSchema,
  SkillTargetInputSchema,
  TrustSkillsInputSchema,
  UndoSkillMoveInputSchema,
  type WsServerMessage
} from "@acp/shared";
import { scrubSecretsAndPii } from "@acp/core";
import type { SkillService } from "../skills/skill-service.js";

type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { flatten(): unknown } };
};

const scrub = (text: string) => scrubSecretsAndPii(text).text;

const CODE_STATUS = { BAD_REQUEST: 400, NOT_FOUND: 404, CONFLICT: 409 } as const;

function failure(c: Context, err: unknown) {
  const code = (err as { code?: string } | null)?.code;
  const message = scrub(err instanceof Error ? err.message : "Request failed");
  return c.json({ error: message }, CODE_STATUS[code as keyof typeof CODE_STATUS] ?? 500);
}

/** Skill routes. The security middleware lets only the app token reach them, never an MCP token. */
export function registerSkillRoutes(app: Hono, skills: SkillService, publish: (msg: WsServerMessage) => void): void {
  const changed = () => publish({ kind: "skills.changed" });

  app.get("/api/skills", async (c) => {
    try {
      const list = await skills.list(c.req.query("workspaceId") || null);
      const cli = list.cli.map((skill) => ({
        ...skill,
        description: scrub(skill.description),
        error: skill.error === null ? null : scrub(skill.error)
      }));
      return c.json({ ...list, cli });
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  app.get("/api/skills/:scope/:name", async (c) => {
    const scope = SkillScopeSchema.safeParse(c.req.param("scope"));
    if (!scope.success) return c.json({ error: "Unknown kind of skill" }, 400);
    try {
      const ref = { scope: scope.data, name: c.req.param("name") };
      return c.json({ skillMd: await skills.readSkillMd(ref, c.req.query("workspaceId") || null) });
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  /** A POST that changes skills: checked input, then `skills.changed`. */
  function change<T>(route: string, schema: Schema<T>, run: (input: T) => unknown) {
    app.post(`/api/skills/${route}`, async (c) => {
      const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        const result = await run(parsed.data);
        changed();
        return c.json(result ?? { ok: true });
      } catch (err: unknown) {
        // A move that fails half way has still changed what is listed.
        if (route.startsWith("cli-")) changed();
        return failure(c, err);
      }
    });
  }

  change("enabled", SetSkillEnabledInputSchema, ({ scope, name, workspaceId, enabled }) =>
    skills.setEnabled({ scope, name }, workspaceId, enabled));
  change("save", SaveSkillInputSchema, ({ scope, name, workspaceId, skillMd }) => skills.save({ scope, name }, workspaceId, skillMd));
  change("delete", SkillTargetInputSchema, ({ scope, name, workspaceId }) => skills.remove({ scope, name }, workspaceId));
  change("import", ImportSkillInputSchema, async (input) => ({
    skill: await skills.importPath(input.path, input.scope, input.workspaceId)
  }));
  change("trust", TrustSkillsInputSchema, (input) => skills.trustProject(input.workspaceId, input.skills));
  change("cli-choice", SkillChoiceInputSchema, (input) => skills.choose(input.realPath, input.choice));
  change("cli-undo", UndoSkillMoveInputSchema, (input) => skills.undoMove(input.realPath));
}
