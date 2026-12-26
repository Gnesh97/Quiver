import type { Context, Hono } from "hono";
import {
  ApproveSkillInstallInputSchema,
  ImportSkillInputSchema,
  ProposeSkillInputSchema,
  SaveSkillInputSchema,
  SetSkillEnabledInputSchema,
  SkillChoiceInputSchema,
  SkillInstallRequestSchema,
  SkillScopeSchema,
  SkillTargetInputSchema,
  TrustSkillsInputSchema,
  UndoSkillMoveInputSchema,
  type WsServerMessage
} from "@acp/shared";
import { scrubSecretsAndPii } from "@acp/core";
import type { SkillInstaller } from "../skills/skill-install.js";
import type { SkillService } from "../skills/skill-service.js";

type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { flatten(): unknown } };
};

const scrub = (text: string) => scrubSecretsAndPii(text).text;

const CODE_STATUS = { BAD_REQUEST: 400, NOT_FOUND: 404, CONFLICT: 409 } as const;

function failure(c: Context, err: unknown) {
  const code = (err as { code?: string } | null)?.code;
  const message = scrub(err instanceof Error ? err.message : "Request failed");
  // The app then asks whether to replace that skill.
  const exists = (err as { exists?: boolean } | null)?.exists ? { exists: true } : {};
  return c.json({ error: message, ...exists }, CODE_STATUS[code as keyof typeof CODE_STATUS] ?? 500);
}

/** Skill routes. The security middleware lets only the app token reach them, never an MCP token. */
export function registerSkillRoutes(app: Hono, skills: SkillService, installer: SkillInstaller, publish: (msg: WsServerMessage) => void): void {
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

  app.get("/api/skills/installs", (c) => {
    const status = SkillInstallRequestSchema.shape.status.optional().safeParse(c.req.query("status"));
    if (!status.success) return c.json({ error: "Unknown status" }, 400);
    return c.json({ requests: installer.list(status.data) });
  });

  app.post("/api/skills/installs", async (c) => {
    const parsed = ProposeSkillInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const { url, ...from } = parsed.data;
    try {
      return c.json({ request: await installer.propose(url, from) }, 201);
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  app.get("/api/skills/installs/:id/file", async (c) => {
    const file = c.req.query("path");
    if (!file) return c.json({ error: "Give the path of a file." }, 400);
    try {
      return c.json({ path: file, text: await installer.readFile(c.req.param("id"), file) });
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  app.post("/api/skills/installs/:id/approve", async (c) => {
    const parsed = ApproveSkillInstallInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json(await installer.approve(c.req.param("id"), parsed.data.scope, { replace: parsed.data.replace }));
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  app.post("/api/skills/installs/:id/dismiss", async (c) => {
    try {
      return c.json({ request: await installer.dismiss(c.req.param("id")) });
    } catch (err: unknown) {
      return failure(c, err);
    }
  });

  app.get("/api/skills/:scope/:name", async (c) => {
    const scope = SkillScopeSchema.safeParse(c.req.param("scope"));
    if (!scope.success) return c.json({ error: "Unknown kind of skill" }, 400);
    try {
      const ref = { scope: scope.data, name: c.req.param("name") };
      return c.json(await skills.readSkillMd(ref, c.req.query("workspaceId") || null, c.req.query("folder") || undefined));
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
  change("save", SaveSkillInputSchema, ({ scope, name, workspaceId, skillMd, folder, version }) =>
    skills.save({ scope, name }, workspaceId, skillMd, { folder, version }));
  change("delete", SkillTargetInputSchema, ({ scope, name, workspaceId, folder }) => skills.remove({ scope, name }, workspaceId, folder));
  change("import", ImportSkillInputSchema, async (input) => ({
    skill: await skills.importPath(input.path, input.scope, input.workspaceId)
  }));
  change("trust", TrustSkillsInputSchema, (input) => skills.trustProject(input.workspaceId, input.skills));
  change("cli-choice", SkillChoiceInputSchema, (input) => skills.choose(input.realPath, input.choice));
  change("cli-undo", UndoSkillMoveInputSchema, (input) => skills.undoMove(input.realPath));
}
