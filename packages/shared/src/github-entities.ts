import { z } from "zod";

export const MAX_GITHUB_ENTITY_REFS = 15;

export const GithubCheckSchema = z.object({
  name: z.string(),
  bucket: z.string(),
  link: z.string()
});

export const FailedCheckSchema = z.object({ name: z.string(), url: z.string(), log: z.string() });
export type FailedCheck = z.infer<typeof FailedCheckSchema>;

export const FixChecksInputSchema = z.object({ names: z.array(z.string().min(1)).min(1).max(5) });

export const GithubDatabaseIdSchema = z.string().regex(/^[1-9]\d*$/);

export const GithubReviewThreadsPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(z.object({
            isResolved: z.boolean(),
            comments: z.object({ nodes: z.array(z.object({ fullDatabaseId: GithubDatabaseIdSchema.nullable() })) })
          }))
        })
      })
    })
  })
});

export const GithubRepoSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Expected owner/name")
  .refine((value) => {
    const [owner, name] = value.split("/");
    return owner !== "." && owner !== ".." && name !== "." && name !== "..";
  }, "Invalid repository name");

export const GithubReleaseTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._/+@-]+$/, "Invalid release tag")
  .refine((value) => !value.startsWith("-") && !value.includes(".."), "Invalid release tag");

export const GithubCommitShaSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{7,40}$/i, "Invalid commit SHA");

export const GithubEntityRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pr"),
    number: z.number().int().positive(),
    repo: GithubRepoSchema.optional()
  }),
  z.object({
    kind: z.literal("issue"),
    number: z.number().int().positive(),
    repo: GithubRepoSchema.optional()
  }),
  z.object({
    kind: z.literal("release"),
    tag: GithubReleaseTagSchema,
    repo: GithubRepoSchema.optional()
  }),
  z.object({
    kind: z.literal("run"),
    id: z.number().int().positive(),
    repo: GithubRepoSchema.optional()
  }),
  z.object({
    kind: z.literal("commit"),
    sha: GithubCommitShaSchema,
    repo: GithubRepoSchema.optional()
  })
]);
export type GithubEntityRef = z.infer<typeof GithubEntityRefSchema>;

export const ResolveGithubEntitiesInputSchema = z.object({
  refs: z.array(GithubEntityRefSchema).max(MAX_GITHUB_ENTITY_REFS)
});
export type ResolveGithubEntitiesInput = z.infer<typeof ResolveGithubEntitiesInputSchema>;

export const GithubEntityStatusSchema = z.enum([
  "open",
  "merged",
  "closed",
  "draft",
  "success",
  "failure",
  "pending",
  "published",
  "unknown"
]);
export type GithubEntityStatus = z.infer<typeof GithubEntityStatusSchema>;

export const GithubEntitySummarySchema = z.object({
  key: z.string().min(1),
  kind: z.enum(["pr", "issue", "release", "run", "commit"]),
  label: z.string().min(1),
  title: z.string().nullable(),
  status: GithubEntityStatusSchema,
  url: z.url().nullable(),
  meta: z.string().nullable()
});
export type GithubEntitySummary = z.infer<typeof GithubEntitySummarySchema>;

export const ResolveGithubEntitiesResponseSchema = z.object({
  repo: z.string().nullable(),
  available: z.boolean(),
  entities: z.record(z.string(), GithubEntitySummarySchema)
});
export type ResolveGithubEntitiesResponse = z.infer<typeof ResolveGithubEntitiesResponseSchema>;

export function githubEntityKey(ref: GithubEntityRef, defaultRepo?: string | null): string {
  const repo = (ref.repo ?? defaultRepo ?? "").trim().toLowerCase();
  const prefix = repo ? `${repo}:` : "";
  switch (ref.kind) {
    case "pr":
      return `${prefix}pr:${ref.number}`;
    case "issue":
      return `${prefix}issue:${ref.number}`;
    case "release":
      return `${prefix}release:${ref.tag}`;
    case "run":
      return `${prefix}run:${ref.id}`;
    case "commit":
      return `${prefix}commit:${ref.sha.toLowerCase()}`;
  }
}

export const TaskDiffSummaryFileSchema = z.object({
  path: z.string().min(1),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative()
});
export type TaskDiffSummaryFile = z.infer<typeof TaskDiffSummaryFileSchema>;

export const TaskDiffSummarySchema = z.object({
  available: z.boolean(),
  files: z.array(TaskDiffSummaryFileSchema),
  totalAdded: z.number().int().nonnegative(),
  totalRemoved: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  diffLineCount: z.number().int().nonnegative().optional()
});
export type TaskDiffSummary = z.infer<typeof TaskDiffSummarySchema>;
