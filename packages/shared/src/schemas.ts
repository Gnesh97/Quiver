import { z } from "zod";
import { GithubDatabaseIdSchema } from "./github-entities.js";
import { ModelEffortsSchema, ModelSelectionInputSchema } from "./model-catalog.js";
import { EffortLevelSchema, ModelSelectionSchema, SelectionStateSchema } from "./model-selection.js";
import { SafeRelPathSchema, VaultConfigSchema, VaultSyncRecordSchema } from "./vault.js";
export { SafeRelPathSchema };
export { EffortLevelSchema, type EffortLevel } from "./model-selection.js";

/** For the YAML files: unlike zod 4's `.int()`, it also takes integers beyond 2^53, which they always could hold. */
const fileInt = () => z.number().refine(Number.isInteger, "Expected an integer");

export const DEFAULT_DENY_PATHS = [
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.test.example",
  "*.pem",
  "*.key"
];

export const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

export function isNpmNoTestStub(script: string): boolean {
  return (
    script.trim().length === 0 ||
    /^\s*echo\s+(["']?)Error:\s*no test specified\1\s*&&\s*exit\s+1\s*$/i.test(script)
  );
}

export const AcpCommandSpecSchema = z.object({
  command: z.string().trim().min(1).max(200),
  args: z.array(z.string().max(1000)).max(64).default([]),
  timeoutSec: z.number().int().min(1).max(300).default(60)
});
export type AcpCommandSpec = z.infer<typeof AcpCommandSpecSchema>;

export const AcpProjectConfigSchema = z.object({
  version: z.literal(1),
  bootstrap: z
    .object({
      link: z.array(SafeRelPathSchema).max(32).default([]),
      copy: z.array(SafeRelPathSchema).max(32).default([]),
      prepareCommands: z.array(AcpCommandSpecSchema).max(10).default([]),
      cleanupCommands: z.array(AcpCommandSpecSchema).max(10).default([])
    })
    .prefault({}),
  env: z
    .object({
      template: SafeRelPathSchema.nullable().default(null),
      target: SafeRelPathSchema.default(".env"),
      overrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(2000)).default({}),
      denyPaths: z.array(z.string().trim().min(1).max(200)).max(64).default(DEFAULT_DENY_PATHS)
    })
    .prefault({}),
  verify: z.object({
    build: z.array(AcpCommandSpecSchema).max(5).default([]),
    lint: z.array(AcpCommandSpecSchema).max(5).default([]),
    test: z.array(AcpCommandSpecSchema).max(5).default([])
  }).prefault({})
});
export type AcpProjectConfig = z.infer<typeof AcpProjectConfigSchema>;

export const SetupStackSchema = z.enum(["node", "python", "go", "rust"]);
export type SetupStack = z.infer<typeof SetupStackSchema>;

export const SetupProposalSchema = z.object({
  exists: z.boolean(),
  stacks: z.array(SetupStackSchema),
  setup: AcpProjectConfigSchema
});
export type SetupProposal = z.infer<typeof SetupProposalSchema>;

export const SetupInputSchema = z.object({
  setup: AcpProjectConfigSchema,
  approve: z.boolean()
});
export type SetupInput = z.infer<typeof SetupInputSchema>;

export const ModelTierSchema = z.enum(["fast", "balanced", "frontier"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const RoutingSignalsSchema = z.object({
  oracleStrength: z.number().int().min(0).max(2),
  impactRadius: z.number().int().min(0).max(2),
  dependencyDepth: z.number().int().min(0).max(2),
  ambiguity: z.number().int().min(0).max(2),
  contextSize: z.number().int().min(0).max(2),
  reasons: z.array(z.string())
});
export type RoutingSignals = z.infer<typeof RoutingSignalsSchema>;

export const RoutingDecisionSchema = z.object({
  tier: ModelTierSchema,
  effort: EffortLevelSchema,
  model: z.string().nullable(),
  score: z.number().int().min(0).max(10),
  signals: RoutingSignalsSchema,
  rationale: z.array(z.string()),
  overridden: z.boolean()
});
export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>;

export const RoutingOverrideSchema = z.object({
  tier: ModelTierSchema.optional(),
  effort: EffortLevelSchema.optional(),
  model: z.string().trim().min(1).optional()
});
export type RoutingOverride = z.infer<typeof RoutingOverrideSchema>;

export const RoutingFileSchema = z.object({
  modelEfforts: ModelEffortsSchema.optional(),
  version: z.literal(1),
  contextTokenBudget: fileInt().positive().default(6000),
  circuitBreaker: z.object({
    maxRepeatedErrors: fileInt().positive().default(3),
    maxConsecutiveToolErrors: fileInt().positive().default(4),
    maxDiffLines: fileInt().positive().default(1500)
  }).prefault({}),
  tierModels: z.record(z.string(), z.object({
    fast: z.string().nullable(),
    balanced: z.string().nullable(),
    frontier: z.string().nullable()
  })),
  matrix: z.array(z.object({
    maxScore: z.number().int().min(0).max(10),
    tier: ModelTierSchema,
    effort: EffortLevelSchema
  })).min(1)
});
export type RoutingFile = z.infer<typeof RoutingFileSchema>;

/** The finding that stands in for a reviewer whose output held no verdict, so that the gate stays closed. */
export const NO_VERDICT_FINDING = "Audit returned no parseable verdict";

export const RoutingPairSchema = z.object({ tier: ModelTierSchema, effort: EffortLevelSchema });
export type RoutingPair = z.infer<typeof RoutingPairSchema>;

/** One row of the matrix that real runs say should change. */
export const RoutingSuggestionSchema = z.object({
  maxScore: z.number().int().min(0).max(10),
  from: RoutingPairSchema,
  to: RoutingPairSchema,
  samples: z.number().int().positive(),
  firstPassRate: z.number().min(0).max(1),
  /** Null when no run reported tokens, or none passed. */
  unitsPerPass: z.number().nullable(),
  reason: z.string()
});
export type RoutingSuggestion = z.infer<typeof RoutingSuggestionSchema>;

export const ContextSummarySchema = z.object({
  filesIncluded: z.number().int().nonnegative(),
  totalTokensEstimate: z.number().int().nonnegative(),
  budgetTokens: z.number().int().positive(),
  secretsMasked: z.number().int().nonnegative(),
  dedupedInstructions: z.array(z.string()),
  usedRipgrep: z.boolean()
});
export type ContextSummary = z.infer<typeof ContextSummarySchema>;

export const InboxItemKindSchema = z.enum(["permission", "doom_loop", "verification_failed", "merge_conflict", "quota_reached"]);
export type InboxItemKind = z.infer<typeof InboxItemKindSchema>;

export const InboxItemStatusSchema = z.enum(["pending", "approved", "rejected", "dismissed"]);
export type InboxItemStatus = z.infer<typeof InboxItemStatusSchema>;

export const InboxItemSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().nullable(),
  kind: InboxItemKindSchema,
  status: InboxItemStatusSchema,
  title: z.string(),
  detail: z.string(),
  payload: z.record(z.string(), z.unknown()),
  resolutionNote: z.string().nullable(),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable()
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const ResolveInboxInputSchema = z.object({
  selection: ModelSelectionInputSchema.optional(),
  decision: z.enum(["approved", "rejected", "dismissed"]),
  note: z.string().optional(),
  switchToFullAuto: z.boolean().optional()
});
export type ResolveInboxInput = z.infer<typeof ResolveInboxInputSchema>;

export const VerifyCheckResultSchema = z.object({
  name: z.enum(["build", "lint", "test"]),
  command: z.string(),
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  outputTail: z.string(),
  durationMs: z.number().nonnegative()
});
export type VerifyCheckResult = z.infer<typeof VerifyCheckResultSchema>;

export const AuditFindingSchema = z.object({
  severity: z.enum(["high", "medium", "low"]),
  filePath: z.string().optional(),
  summary: z.string()
});
export type AuditFinding = z.infer<typeof AuditFindingSchema>;

/** What a person is told about a failure. Internal codes are never shown. */
export const TASK_FAILURE_REASONS = {
  REPO_DIRTY: "Commit, stash, or ignore uncommitted changes before starting a task.",
  NO_CHANGES_PRODUCED: "The worker finished without changing any files.",
  WORKTREE_ERROR: "The work folder could not be prepared. Check the activity for details, then start the task again."
} as const;

/** Why a task failed, or why a waiting one cannot start yet. */
export const TaskFailureSchema = z.object({
  failureCode: z.string(),
  failureReason: z.string(),
  /** The first few files in the way, and how many there are in all. */
  failureFiles: z.array(z.string()).optional(),
  failureFileCount: z.number().int().nonnegative().optional()
});
export type TaskFailure = z.infer<typeof TaskFailureSchema>;

/** A command or path the CLI refused during the latest run. */
export const TaskDeniedSchema = z.object({
  target: z.string(),
  reason: z.string(),
  count: z.number().int().min(1)
});
export type TaskDenied = z.infer<typeof TaskDeniedSchema>;

/** Who the latest run really ran on, also when the task was left to Auto. */
export const RanWithSchema = z.object({
  provider: z.string(),
  accountId: z.string().optional(),
  accountLabel: z.string().optional(),
  model: z.string().optional()
});
export type RanWith = z.infer<typeof RanWithSchema>;

export const EvidenceBundlePayloadSchema = z.object({
  checks: z.array(VerifyCheckResultSchema),
  audit: z.object({
    partial: z.boolean().optional(),
    reviewerMembershipId: z.string().nullable(),
    reviewerAdapter: z.string().nullable(),
    sameMembershipFallback: z.boolean(),
    summary: z.string(),
    findings: z.array(AuditFindingSchema)
  }).nullable(),
  riskyFiles: z.array(z.string()),
  diffLineCount: z.number().int().nonnegative(),
  ranWith: RanWithSchema.optional(),
  failure: TaskFailureSchema.optional(),
  /** Set when the checks passed: what they ran on, so publishing the same content does not run them again. */
  verified: z.string().optional()
});
export type EvidenceBundlePayload = z.infer<typeof EvidenceBundlePayloadSchema>;

export const ArtifactKindSchema = z.enum(["evidence_bundle", "audit_report", "spec"]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  runId: z.string().nullable(),
  kind: ArtifactKindSchema,
  title: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime()
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const DiffCommentStatusSchema = z.enum(["open", "addressed", "resolved"]);
export type DiffCommentStatus = z.infer<typeof DiffCommentStatusSchema>;

/** The GitHub author associations that are trusted without asking: owner, member and collaborator. */
export const WRITERS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export const DiffCommentSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  filePath: SafeRelPathSchema,
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  codeSnippet: z.string().max(4000).default(""),
  body: z.string().min(1).max(4000),
  status: DiffCommentStatusSchema,
  triggeredRunId: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable().default(null),
  /** Set for a comment fetched from GitHub: its id there, and who wrote it. Such text is not the user's own. */
  externalId: z.string().nullable().default(null),
  author: z.string().nullable().default(null),
  authorAssociation: z.string().nullable().default(null)
});
export type DiffComment = z.infer<typeof DiffCommentSchema>;

export const ReviewCommentsInputSchema = z.object({ includeOutsiders: z.boolean().default(false) });

export const CreateDiffCommentInputSchema = z
  .object({
    filePath: SafeRelPathSchema,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    codeSnippet: z.string().max(4000).default(""),
    body: z.string().trim().min(1).max(4000),
    triggerFix: z.boolean().default(true)
  })
  .refine((v) => v.endLine >= v.startLine, { message: "endLine must be >= startLine", path: ["endLine"] });
export type CreateDiffCommentInput = z.infer<typeof CreateDiffCommentInputSchema>;

export const UpdateDiffCommentInputSchema = z.object({
  status: z.enum(["open", "resolved"])
});
export type UpdateDiffCommentInput = z.infer<typeof UpdateDiffCommentInputSchema>;

export const AttachedFolderAccessSchema = z.enum(["read-only", "read-write"]);
export type AttachedFolderAccess = z.infer<typeof AttachedFolderAccessSchema>;

export const AttachedFolderSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1).max(1000),
  label: z.string().trim().min(1).max(80),
  access: AttachedFolderAccessSchema.default("read-only")
});
export type AttachedFolder = z.infer<typeof AttachedFolderSchema>;

export const AttachedFolderInputSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  label: z.string().trim().min(1).max(80).optional(),
  access: AttachedFolderAccessSchema.default("read-only")
});
export type AttachedFolderInput = z.infer<typeof AttachedFolderInputSchema>;

export const UpdateAttachedFoldersInputSchema = z.object({
  folders: z.array(AttachedFolderInputSchema).max(12)
});
export type UpdateAttachedFoldersInput = z.infer<typeof UpdateAttachedFoldersInputSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  mainBranch: z.string().min(1).default("main"),
  allowBootstrapCommands: z.boolean().default(false),
  acpConfig: AcpProjectConfigSchema.nullable().default(null),
  attachedFolders: z.array(AttachedFolderSchema).default([]),
  vaultSubpath: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const CreateWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().trim().min(1),
  mainBranch: z.string().trim().min(1).optional(),
  allowBootstrapCommands: z.boolean().optional()
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInputSchema>;

export const UpdateMainBranchInputSchema = z.strictObject({ mainBranch: z.string().min(1) });

export const FileRefDestinationSchema = z.enum(["chat", "worker"]).default("worker");
export type FileRefDestination = z.infer<typeof FileRefDestinationSchema>;

export const TaskProfileIdSchema = z.enum([
  "quick_fix",
  "spec_feature",
  "deep_debug",
  "cross_review",
  "report"
]);
export type TaskProfileId = z.infer<typeof TaskProfileIdSchema>;

export const SpecTaskSchema = z.object({
  key: z.string().regex(/^[a-z0-9-]{1,32}$/),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1).max(4000),
  files: z.array(SafeRelPathSchema).default([]),
  dependsOn: z.array(z.string()).default([]),
  profile: TaskProfileIdSchema.default("spec_feature")
});
export type SpecTask = z.infer<typeof SpecTaskSchema>;

export const SpecDraftSchema = z.object({
  summary: z.string(),
  design: z.string(),
  acceptanceCriteria: z.array(z.string()).min(1),
  affectedModules: z.array(z.string())
});
export type SpecDraft = z.infer<typeof SpecDraftSchema>;

export const SpecAssumptionSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["assumption", "contradiction", "objection"]),
    statement: z.string(),
    severity: z.enum(["high", "medium", "low"]),
    redFlag: z.boolean().default(false),
    rationale: z.string().default("")
  })
  .transform((a) => ({ ...a, redFlag: a.redFlag || a.kind !== "assumption" }));
export type SpecAssumption = z.infer<typeof SpecAssumptionSchema>;

export const SpecReviewSchema = z.object({
  edgeCases: z.array(z.string()),
  costRisks: z.array(z.string()),
  assumptions: z.array(SpecAssumptionSchema),
  finalSpec: z.string().min(1),
  tasks: z.array(SpecTaskSchema).min(1).max(8)
});
export type SpecReview = z.infer<typeof SpecReviewSchema>;

export const DagNodeSchema = SpecTaskSchema.extend({ serializedAfter: z.array(z.string()) });
export type DagNode = z.infer<typeof DagNodeSchema>;

export const DagPlanSchema = z.object({ nodes: z.array(DagNodeSchema) });
export type DagPlan = z.infer<typeof DagPlanSchema>;

export const SpecPayloadSchema = z.object({
  selectionState: SelectionStateSchema.optional(),
  pausedPass: z.enum(["architect", "skeptic"]).optional(),
  pauseId: z.string().min(1).optional(),
  attemptPid: z.number().int().positive().optional(),
  /** Process creation time reported by the OS, in Unix milliseconds. */
  attemptStartedAt: z.number().int().positive().optional(),
  status: z.enum(["running", "awaiting_model", "awaiting_approval", "approved", "failed"]),
  request: z.string(),
  chatSessionId: z.string().nullable(),
  /** The GitHub issue the request came from; its tasks carry the number. */
  issueNumber: z.number().int().positive().nullable().optional(),
  draft: SpecDraftSchema.nullable(),
  review: SpecReviewSchema.nullable(),
  plan: DagPlanSchema.nullable(),
  resolutions: z.record(z.string(), z.string()),
  taskIds: z.record(z.string(), z.string()),
  architectMembershipId: z.string().nullable(),
  skepticMembershipId: z.string().nullable(),
  sameMembershipFallback: z.boolean(),
  error: z.string().nullable()
});
export type SpecPayload = z.infer<typeof SpecPayloadSchema>;

/** An issue as the user saw it: the daemon reads it again and refuses when the hash differs. */
export const IssueSelectionSchema = z.object({
  number: z.number().int().positive(),
  includeOutsiders: z.boolean(),
  hash: z.string().regex(/^[0-9a-f]{40}$/)
});
export type IssueSelection = z.infer<typeof IssueSelectionSchema>;

export const PullRequestPreviewInputSchema = IssueSelectionSchema.omit({ hash: true }).extend({
  checks: z.array(z.string().trim().min(1).max(500)).max(100)
});
export type PullRequestPreviewInput = z.infer<typeof PullRequestPreviewInputSchema>;

export const IssuePreviewInputSchema = z.object({
  ref: z.string().trim().min(1).max(500),
  instructions: z.string().trim().max(4000).default(""),
  includeOutsiders: z.boolean().default(false)
});
export type IssuePreviewInput = z.input<typeof IssuePreviewInputSchema>;

export const CreateSpecInputSchema = z.object({
  selection: ModelSelectionInputSchema.optional(),
  request: z.string().trim().min(1).max(8000),
  chatSessionId: z.string().trim().min(1).optional(),
  /** `request` is then what the user asks for; the issue text is added to it. */
  issue: IssueSelectionSchema.optional()
});
export type CreateSpecInput = z.infer<typeof CreateSpecInputSchema>;

export const ApproveSpecInputSchema = z.object({
  resolutions: z.record(z.string(), z.string().min(1).max(2000)).default({})
});
export type ApproveSpecInput = z.infer<typeof ApproveSpecInputSchema>;

export const SkillRegistrySchema = z.object({
  version: z.literal(1),
  maxSkills: z.number().int().min(1).max(3).default(3),
  skills: z.array(z.object({
    id: z.string(),
    profiles: z.array(TaskProfileIdSchema),
    keywords: z.array(z.string()),
    instructions: z.string()
  })),
  mcpTools: z.partialRecord(TaskProfileIdSchema, z.array(z.enum(["memory_search", "memory_add", "memory_supersede"])))
});
export type SkillRegistry = z.infer<typeof SkillRegistrySchema>;

export const SkillScopeSchema = z.enum(["project", "global", "cli", "builtin"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

/** A lower-case folder name that Windows accepts. */
export const SkillNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine((name) => !/^(con|nul|aux|prn|com[1-9]|lpt[1-9])$/.test(name), "Windows reserves this name");

/** A file in a skill, taken as it is: a name may start with a space. Ten names of 255 characters is the deepest a skill goes. */
export const SkillFilePathSchema = z.string().min(1).max(2600);

export const SkillRefSchema = z.object({ scope: SkillScopeSchema, name: SkillNameSchema });
export type SkillRef = z.infer<typeof SkillRefSchema>;

export const skillKey = (ref: SkillRef): string => `${ref.scope}:${ref.name}`;

/** A skill chosen twice counts once: the run and task tables hold each one once. */
const ChosenSkillsSchema = z
  .array(SkillRefSchema)
  .max(10)
  .transform((refs) => [...new Map(refs.map((ref) => [skillKey(ref), ref])).values()])
  .optional();

export const SkillSummarySchema = z.object({
  scope: SkillScopeSchema,
  /** Not held to `SkillNameSchema`: a broken package is listed too, with its `error`. */
  name: z.string(),
  description: z.string(),
  dir: z.string(),
  hash: z.string(),
  enabled: z.boolean(),
  trusted: z.boolean(),
  /** `promptCost` of the text the skill adds when it is chosen. */
  cost: z.number().int().nonnegative(),
  hasScripts: z.boolean(),
  files: z.array(z.string()),
  error: z.string().nullable()
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const CliSkillSchema = z.object({
  path: z.string(),
  realPath: z.string(),
  name: z.string(),
  description: z.string(),
  nativeAdapters: z.array(z.string()),
  choice: z.enum(["pending", "moved", "keep", "ignore"]),
  error: z.string().nullable(),
  /** Names the content, as `SkillSummary.hash` does. Missing when the skill cannot be read. */
  hash: z.string().optional()
});
export type CliSkill = z.infer<typeof CliSkillSchema>;

const SkillWorkspaceIdSchema = z.string().min(1).nullable().default(null);
const SkillSwitchTargetSchema = SkillRefSchema.extend({ workspaceId: SkillWorkspaceIdSchema });
/** `folder` tells apart the skills that share a name. It is only compared with the folders the daemon lists. */
export const SkillTargetInputSchema = SkillSwitchTargetSchema.extend({ folder: z.string().min(1).max(255).optional() });
export const SetSkillEnabledInputSchema = SkillSwitchTargetSchema.extend({ enabled: z.boolean() });
/** `version` is the one of the text that was read; a file that is another by now is not overwritten. */
export const SaveSkillInputSchema = SkillTargetInputSchema.extend({ skillMd: z.string(), version: z.string().min(1).optional() });
export const ImportSkillInputSchema = z.object({
  path: z.string().min(1),
  scope: z.enum(["project", "global"]),
  workspaceId: SkillWorkspaceIdSchema
});
/** The project skills the user has read; nothing else is approved. */
export const TrustSkillsInputSchema = z.object({
  workspaceId: z.string().min(1),
  skills: z.array(z.object({ name: z.string(), hash: z.string().min(1) }))
});
export const SkillChoiceInputSchema = z.object({ realPath: z.string().min(1), choice: z.enum(["move", "keep", "ignore"]) });
export const UndoSkillMoveInputSchema = z.object({ realPath: z.string().min(1) });

export const SkillInstallRequestSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().nullable(),
  chatSessionId: z.string().nullable(),
  sourceUrl: z.string(),
  /** The full SHA of the commit that the link led to. */
  commit: z.string(),
  status: z.enum(["pending", "installed", "dismissed"]),
  name: z.string(),
  description: z.string(),
  preview: z.string(),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int().nonnegative() })),
  hasScripts: z.boolean(),
  createdAt: z.string().datetime()
});
export type SkillInstallRequest = z.infer<typeof SkillInstallRequestSchema>;

export const ProposeSkillInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  workspaceId: SkillWorkspaceIdSchema,
  chatSessionId: z.string().min(1).nullable().default(null)
});
export const ApproveSkillInstallInputSchema = z.object({
  scope: z.enum(["project", "global"]),
  /** Set only after the user has agreed to lose the skill that has the same name. */
  replace: z.boolean().default(false)
});

export const TaskStatusSchema = z.enum([
  "queued",
  "running",
  "needs_approval",
  "verifying",
  "ready_to_merge",
  "done",
  "failed"
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PermissionModeSchema = z.enum(["ask", "auto_edit", "full_auto"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const GithubIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().transform((body) => body ?? ""),
  state: z.string(),
  url: z.string(),
  comments: z.array(z.object({ author: z.string(), authorAssociation: z.string(), body: z.string() }))
});
export type GithubIssue = z.infer<typeof GithubIssueSchema>;

export const OpenPullRequestSchema = GithubIssueSchema.pick({ number: true, title: true, body: true, url: true }).extend({
  headRefName: z.string(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  baseRefName: z.string(),
  isCrossRepository: z.boolean()
});

/** A REST review comment with its database ID decoded as a decimal string. */
export const GithubReviewCommentSchema = z.object({
  id: GithubDatabaseIdSchema,
  path: z.string(),
  /** Null once the commented line is gone. */
  line: z.number().int().positive().nullable().default(null),
  start_line: z.number().int().positive().nullable().default(null),
  /** "LEFT" is the old side of the diff: a removed line. */
  side: z.string().nullable().optional(),
  start_side: z.string().nullable().optional(),
  in_reply_to_id: z.number().nullable().optional(),
  body: z.string(),
  diff_hunk: z.string().default(""),
  user: z.object({ login: z.string() }).nullable(),
  author_association: z.string().default("NONE")
});

export const TaskSchema = z.object({
  ...TaskFailureSchema.partial().shape,
  ...RanWithSchema.partial().shape,
  selectionState: SelectionStateSchema.optional(),
  denied: TaskDeniedSchema.optional(),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  prompt: z.string().min(1),
  profile: TaskProfileIdSchema.default("quick_fix"),
  status: TaskStatusSchema,
  archivedAt: z.string().datetime().nullable().default(null),
  chatSessionId: z.string().nullable().default(null),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  baseBranch: z.string().nullable().optional(),
  runCount: z.number().int().nonnegative().default(0),
  handoffCount: z.number().int().nonnegative().default(0),
  dependsOn: z.array(z.string()).default([]),
  specArtifactId: z.string().nullable().default(null),
  portBase: z.number().int().nullable().default(null),
  mergeQueuedAt: z.string().datetime().nullable().default(null),
  /** The restore point the task was started from. */
  parentCheckpointId: z.string().nullable().default(null),
  /** The GitHub issue the task was started from, and the pull request opened for it. */
  issueNumber: z.number().int().positive().nullable().default(null),
  prNumber: z.number().int().positive().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  prHeadBranch: z.string().nullable().default(null),
  prHeadOid: z.string().nullable().default(null),
  branchPushed: z.boolean().default(false),
  permissionMode: PermissionModeSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type Task = z.infer<typeof TaskSchema>;

export const CreateTaskInputSchema = z.object({
  selection: ModelSelectionInputSchema.optional(),
  workspaceId: z.string().min(1),
  prompt: z.string().trim().min(1),
  profile: TaskProfileIdSchema.default("quick_fix"),
  permissionMode: PermissionModeSchema.optional(),
  membershipId: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  override: RoutingOverrideSchema.optional(),
  skipVerification: z.boolean().optional(),
  chatSessionId: z.string().trim().min(1).optional(),
  /** `prompt` is then what the user asks for; the issue text is added to it. */
  issue: IssueSelectionSchema.optional(),
  pullRequest: PullRequestPreviewInputSchema.extend({ hash: IssueSelectionSchema.shape.hash }).optional(),
  skills: ChosenSkillsSchema
}).refine((input) => !input.issue || !input.pullRequest, "Choose either an issue or a pull request.")
  .refine((input) => !input.selection || !(input.membershipId || input.provider || input.override),
  "Choose either a model selection or legacy routing options.");
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const SteerTaskInputSchema = z.object({
  selection: ModelSelectionInputSchema.optional(),
  instruction: z.string().trim().min(1).max(4000),
  skills: ChosenSkillsSchema
});
export type SteerTaskInput = z.infer<typeof SteerTaskInputSchema>;

export const ErrorClassSchema = z.enum(["rate_limit", "auth", "transient", "fatal", "unknown"]);
export type ErrorClass = z.infer<typeof ErrorClassSchema>;

export const ClassifiedErrorSchema = z.object({
  errorClass: ErrorClassSchema,
  retryAfterSec: z.number().int().positive().nullable(),
  matchedRule: z.string().nullable(),
  summary: z.string(),
  /** The limit covers some models only, so the account stays usable for the others. */
  modelScoped: z.boolean().optional()
});
export type ClassifiedError = z.infer<typeof ClassifiedErrorSchema>;

export const TaskRunStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "stopped",
  "reconciled"
]);
export type TaskRunStatus = z.infer<typeof TaskRunStatusSchema>;

export const TaskRunSchema = z.object({
  selection: ModelSelectionSchema.optional(),
  id: z.string().min(1),
  taskId: z.string().min(1),
  provider: z.string().min(1),
  membershipId: z.string().nullable().default(null),
  externalSessionId: z.string().nullable().default(null),
  handoffFromRunId: z.string().nullable().default(null),
  errorClass: ErrorClassSchema.nullable().default(null),
  summary: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  effort: EffortLevelSchema.nullable().default(null),
  status: TaskRunStatusSchema,
  pid: z.number().int().positive().nullable(),
  logPath: z.string().min(1),
  exitCode: z.number().int().nullable(),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable()
});
export type TaskRun = z.infer<typeof TaskRunSchema>;

export const EventTypeSchema = z.enum([
  "task.status",
  "task.warning",
  "task.discarded",
  "task.pr_opened",
  "run.started",
  "run.output",
  "run.tool",
  "run.denied",
  "run.error",
  "run.handoff",
  "run.steered",
  "run.exited",
  "run.stopped",
  "run.reconciled",
  "diff.commented",
  "routing.selected",
  "context.compiled",
  "inbox.created",
  "inbox.resolved",
  "circuit.tripped",
  "verification.completed",
  "memory.added",
  "memory.superseded",
  "chat.turn.started",
  "chat.turn.completed",
  "chat.handoff",
  "chat.autowake",
  "merge.queued",
  "merge.completed",
  "merge.failed",
  "skill.selected",
  "skill.used"
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const EventSchema = z.object({
  id: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  runId: z.string().nullable(),
  type: EventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  logOffset: z.number().int().nonnegative().nullable(),
  createdAt: z.string().datetime()
});
export type Event = z.infer<typeof EventSchema>;

/** The payload of `skill.selected` and `skill.used`: one event per skill. */
export type SkillEventPayload = { name: string };

export const AdapterCapabilitiesSchema = z.object({
  supportsJsonStream: z.boolean(),
  supportsMidFlightSteering: z.boolean(),
  supportsSessionResume: z.boolean(),
  supportsMcpInjection: z.boolean(),
  supportsEffortFlag: z.boolean(),
  supportsApprovalHook: z.boolean()
});
export type AdapterCapabilities = z.infer<typeof AdapterCapabilitiesSchema>;

const ValidRegexStringSchema = z
  .string()
  .min(1)
  .refine((pattern) => {
    try {
      new RegExp(pattern, "i");
      return true;
    } catch {
      return false;
    }
  }, "Invalid regular expression");

export const ErrorRuleSchema = z.object({
  rate_limit: z.array(ValidRegexStringSchema).default([]),
  auth: z.array(ValidRegexStringSchema).default([]),
  transient: z.array(ValidRegexStringSchema).default([])
});
export type ErrorRules = z.infer<typeof ErrorRuleSchema>;

export const ProviderMembershipConfigSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  adapter: z.string().min(1),
  label: z.string().min(1),
  binary: z.string().min(1),
  priority: fileInt().positive(),
  concurrencyLimit: fileInt().positive().default(1),
  windowLimit: fileInt().positive().default(50),
  windowDurationSec: fileInt().positive().default(18000),
  enabled: z.boolean().default(true),
  /** codex-cli only: the CODEX_HOME folder of this account. */
  codexHome: z.string().trim().min(1).optional(),
  /** claude-code only: the CLAUDE_CONFIG_DIR folder of this account. */
  claudeConfigDir: z.string().trim().min(1).optional()
});
export type ProviderMembershipConfig = z.infer<typeof ProviderMembershipConfigSchema>;

export const ProvidersFileSchema = z.object({
  version: z.literal(1),
  defaultCooldownSec: fileInt().positive().default(300),
  maxHandoffs: z.number().int().min(0).max(5).default(2),
  memberships: z.array(ProviderMembershipConfigSchema).min(1),
  quota: z.object({
    criticalRatio: z.number().min(0.5).max(1).default(0.85),
    minHeadroomGain: z.number().min(0).max(1).default(0.2)
  }).prefault({}),
  errorRules: ErrorRuleSchema
});
export type ProvidersFile = z.infer<typeof ProvidersFileSchema>;

export const ProviderHealthStatusSchema = z.enum([
  "unknown",
  "healthy",
  "cooldown",
  "unavailable"
]);
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatusSchema>;

/** One account limit window as a CLI last reported it. */
export const QuotaWindowSchema = z.object({
  window: z.enum(["five_hour", "weekly"]),
  usedRatio: z.number().min(0).max(1).nullable(),
  resetsAt: z.string().datetime().nullable(),
  status: z.enum(["ok", "warning", "exhausted"]),
  observedAt: z.string().datetime()
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const QuotaNoticeSchema = z.strictObject({
  accountId: ProviderMembershipConfigSchema.shape.id,
  window: z.enum(["local", "five_hour", "weekly"]),
  endsAt: z.string().datetime(),
  firstObservedAt: z.string().datetime(),
  dismissedAt: z.string().datetime().nullable(),
  revision: z.number().int().nonnegative()
});
export type QuotaNotice = z.infer<typeof QuotaNoticeSchema>;

export const QuotaNoticeViewSchema = QuotaNoticeSchema.omit({ firstObservedAt: true, dismissedAt: true }).extend({
  id: z.string().min(1),
  status: z.enum(["warning", "dismissed", "cleared"])
});
export type QuotaNoticeView = z.infer<typeof QuotaNoticeViewSchema>;

/**
 * inputTokens = input tokens NOT read from cache; it never overlaps cachedInputTokens.
 * Total = input + cached + output. Claude cache_creation counts as input.
 */
export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative()
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;
export type TaskUsage = {
  taskId: string;
  title: string;
  runs: number;
  reportedRuns: number;
  usage: TokenUsage;
};
export type LeadUsage = {
  turns: number;
  reportedTurns: number;
  usage: TokenUsage;
};
export type ChatUsageReport = { lead: LeadUsage | null; tasks: TaskUsage[] };

export const ProviderStateSchema = z.object({
  membershipId: z.string().min(1),
  adapter: z.string().min(1),
  label: z.string().min(1),
  priority: fileInt().positive(),
  enabled: z.boolean(),
  healthStatus: ProviderHealthStatusSchema,
  activeRuns: z.number().int().nonnegative(),
  concurrencyLimit: fileInt().positive(),
  windowCount: z.number().int().nonnegative(),
  windowLimit: fileInt().positive(),
  windowDurationSec: fileInt().positive().optional(),
  windowStartedAt: z.string().datetime().nullable(),
  cooldownUntil: z.string().datetime().nullable(),
  lastError: z.string().nullable(),
  lastHealthCheckAt: z.string().datetime().nullable(),
  manualResetAt: z.string().datetime().nullable(),
  quota: z.array(QuotaWindowSchema).default([])
});
export type ProviderState = z.infer<typeof ProviderStateSchema>;

export const DryRunPreviewSchema = z.object({
  workspaceId: z.string().min(1),
  profile: TaskProfileIdSchema,
  permissionMode: PermissionModeSchema.optional(),
  selectedMembershipId: z.string().nullable(),
  /** The account is busy: the task can be started and waits for one. */
  waits: z.boolean().optional(),
  adapter: z.string().nullable(),
  fallbackOrder: z.array(z.string()),
  branchName: z.string().min(1),
  dirtyRepo: z.boolean(),
  capabilities: AdapterCapabilitiesSchema.nullable(),
  warnings: z.array(z.string()),
  routing: RoutingDecisionSchema.nullable().default(null),
  contextSummary: ContextSummarySchema.nullable().default(null)
});
export type DryRunPreview = z.infer<typeof DryRunPreviewSchema>;

/** Written to runtime.json, which workers can read, so it must not hold the API token. */
export const RuntimeInfoSchema = z.object({
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  startedAt: z.string().datetime()
});
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>;

export const DaemonConnectionInfoSchema = RuntimeInfoSchema.extend({
  token: z.string().min(32),
  /** The daemon belongs to another version of the app and could not be replaced yet because it is busy. */
  outdated: z.boolean().default(false)
});
export type DaemonConnectionInfo = z.infer<typeof DaemonConnectionInfoSchema>;

export const MemoryKindSchema = z.enum(["decision", "error_fix", "rule", "note"]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryStatusSchema = z.enum(["active", "superseded"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryItemSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  kind: MemoryKindSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  status: MemoryStatusSchema,
  supersededBy: z.string().nullable().default(null),
  sourceTaskId: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const CreateMemoryInputSchema = z.object({
  kind: MemoryKindSchema,
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(8000),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  sourceTaskId: z.string().trim().min(1).nullable().optional()
});
export type CreateMemoryInput = z.infer<typeof CreateMemoryInputSchema>;

export const SupersedeMemoryInputSchema = CreateMemoryInputSchema.partial({ kind: true });
export type SupersedeMemoryInput = z.infer<typeof SupersedeMemoryInputSchema>;

export const ChatSessionStatusSchema = z.enum(["idle", "running", "awaiting_model", "failed"]);
export type ChatSessionStatus = z.infer<typeof ChatSessionStatusSchema>;

/** A message the user wrote while the Lead was replying. One per chat. */
export const QueuedChatMessageSchema = z.object({
  content: z.string().min(1).max(8000),
  skills: ChosenSkillsSchema
});
export type QueuedChatMessage = z.infer<typeof QueuedChatMessageSchema>;

export const ChatSessionSchema = z.object({
  queued: QueuedChatMessageSchema.optional(),
  branchedFromChatId: z.string().nullable().default(null),
  leadState: SelectionStateSchema.optional(),
  workerSelection: ModelSelectionSchema.optional(),
  pauseId: z.string().min(1).optional(),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  membershipId: z.string().nullable().default(null),
  adapter: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  effort: EffortLevelSchema.nullable().default(null),
  externalSessionId: z.string().nullable().default(null),
  autoWake: z.boolean().default(false),
  status: ChatSessionStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type ChatSession = z.infer<typeof ChatSessionSchema>;

export const ChatMessageRoleSchema = z.enum(["user", "assistant", "system"]);
export type ChatMessageRole = z.infer<typeof ChatMessageRoleSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  chatSessionId: z.string().min(1),
  role: ChatMessageRoleSchema,
  content: z.string(),
  linkedTaskIds: z.array(z.string()).default([]),
  membershipId: z.string().nullable().default(null),
  createdAt: z.string().datetime()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const CreateChatSessionInputSchema = z.object({
  leadSelection: ModelSelectionInputSchema.optional(),
  workerSelection: ModelSelectionInputSchema.optional(),
  title: z.string().trim().min(1).max(120).default("New Chat"),
  membershipId: z.string().trim().min(1).optional(),
  autoWake: z.boolean().default(false)
}).refine((input) => !input.membershipId || !(input.leadSelection || input.workerSelection),
  "Choose either model selections or a legacy account.");
export type CreateChatSessionInput = z.infer<typeof CreateChatSessionInputSchema>;

export const UpdateSelectionInputSchema = z.object({
  selection: ModelSelectionInputSchema,
  revision: z.number().int().nonnegative()
});
export type UpdateSelectionInput = z.infer<typeof UpdateSelectionInputSchema>;

export const ContinueModelInputSchema = UpdateSelectionInputSchema.extend({
  pauseId: z.string().trim().min(1)
});
export type ContinueModelInput = z.infer<typeof ContinueModelInputSchema>;

export const ArchiveTaskInputSchema = z.strictObject({ archived: z.boolean() });

export const DeleteInputSchema = z.strictObject({
  stopRunning: z.boolean().optional(),
  discardChanges: z.boolean().optional()
});
export type DeleteInput = z.infer<typeof DeleteInputSchema>;

export const UpdateChatSessionInputSchema = z.object({
  leadSelection: ModelSelectionInputSchema.optional(),
  workerSelection: ModelSelectionInputSchema.optional(),
  revision: UpdateSelectionInputSchema.shape.revision.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  autoWake: z.boolean().optional(),
  membershipId: z.string().trim().min(1).optional()
}).refine((input) => !input.membershipId || !(input.leadSelection || input.workerSelection),
  "Choose either model selections or a legacy account.")
  .refine(({ leadSelection, workerSelection, revision }) => !(leadSelection || workerSelection) || revision !== undefined,
    { message: "Provide the current revision to change model selections.", path: ["revision"] });
export type UpdateChatSessionInput = z.infer<typeof UpdateChatSessionInputSchema>;

export const BranchChatInputSchema = z.object({ messageId: z.string().min(1) }).strict();

export const SendChatMessageInputSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  skills: ChosenSkillsSchema
});
export type SendChatMessageInput = z.infer<typeof SendChatMessageInputSchema>;

/** The files of a task's work folder as they were when a run ended. */
export const CheckpointSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().nullable(),
  parentId: z.string().nullable(),
  commitSha: z.string().min(1),
  treeSha: z.string().min(1),
  eventId: z.number().int().nullable(),
  logOffset: z.number().int().nonnegative().nullable(),
  label: z.string(),
  createdAt: z.string().datetime()
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const RewindInputSchema = z.object({
  selection: ModelSelectionInputSchema.optional(),
  prompt: z.string().trim().min(1),
  profile: TaskProfileIdSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  membershipId: z.string().trim().min(1).optional()
}).refine((input) => !input.selection || !input.membershipId,
  "Choose either a model selection or a legacy account.");
export type RewindInput = z.infer<typeof RewindInputSchema>;

/** Whether a task's branch could take in the main branch without conflicts. */
export const BranchRebaseStatusSchema = z.object({
  status: z.enum(["up_to_date", "behind_clean", "conflict"]),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  conflictingFiles: z.array(z.string())
});
export type BranchRebaseStatus = z.infer<typeof BranchRebaseStatusSchema>;

/** A failure seen in several tasks that the user has not saved or ignored yet. */
export const PlaybookSuggestionSchema = z.object({
  signature: z.string(),
  title: z.string(),
  sample: z.string(),
  taskCount: z.number().int().positive()
});
export type PlaybookSuggestion = z.infer<typeof PlaybookSuggestionSchema>;

export const SavePlaybookInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(4000),
  target: z.enum(["notes", "agents"])
});
export type SavePlaybookInput = z.infer<typeof SavePlaybookInputSchema>;

export const CheckProposalStatusSchema = z.enum(["pending", "running", "completed", "failed", "dismissed"]);
export type CheckProposalStatus = z.infer<typeof CheckProposalStatusSchema>;

export const CheckProposalSchema = z.object({
  id: z.string().min(1),
  chatSessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  command: z.array(z.string()).min(1).refine((args) => Boolean(args[0]?.trim()), "Executable name is required"),
  reason: z.string().min(1).max(500),
  status: CheckProposalStatusSchema,
  exitCode: z.number().int().nullable(),
  output: z.string().nullable(),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable()
});
export type CheckProposal = z.infer<typeof CheckProposalSchema>;

export const ProposeCheckInputSchema = z.object({
  command: z.array(z.string().max(200)).min(1).max(20)
    .refine((args) => Boolean(args[0]?.trim()), "Executable name is required")
    .transform((args) => [(args[0] ?? "").trim(), ...args.slice(1)]),
  reason: z.string().trim().min(1).max(500)
});
export type ProposeCheckInput = z.infer<typeof ProposeCheckInputSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task.deleted"), taskId: z.string().min(1) }),
  z.object({ kind: z.literal("chat.session.deleted"), chatSessionId: z.string().min(1) }),
  z.object({ kind: z.literal("event"), event: EventSchema }),
  z.object({ kind: z.literal("task.updated"), task: TaskSchema }),
  z.object({ kind: z.literal("workspace.updated"), workspace: WorkspaceSchema }),
  z.object({ kind: z.literal("provider.updated"), provider: ProviderStateSchema }),
  z.object({ kind: z.literal("providers.synced"), providers: z.array(ProviderStateSchema) }),
  QuotaNoticeViewSchema.extend({ kind: z.literal("quota.notice.updated") }),
  z.object({
    kind: z.literal("run.chunk"),
    taskId: z.string(),
    runId: z.string(),
    stream: z.enum(["stdout", "stderr"]),
    line: z.string(),
    offset: z.number().int().nonnegative()
  }),
  z.object({
    kind: z.literal("resync.required"),
    taskId: z.string(),
    runId: z.string()
  }),
  z.object({ kind: z.literal("diff.comment.updated"), comment: DiffCommentSchema }),
  z.object({ kind: z.literal("inbox.updated"), item: InboxItemSchema }),
  z.object({ kind: z.literal("artifact.created"), artifact: ArtifactSchema }),
  z.object({ kind: z.literal("artifact.updated"), artifact: ArtifactSchema }),
  z.object({ kind: z.literal("memory.updated"), item: MemoryItemSchema }),
  z.object({ kind: z.literal("playbooks.updated"), workspaceId: z.string() }),
  z.object({ kind: z.literal("chat.session.updated"), session: ChatSessionSchema }),
  z.object({ kind: z.literal("chat.message.created"), message: ChatMessageSchema }),
  z.object({ kind: z.literal("chat.chunk"), chatSessionId: z.string(), text: z.string() }),
  z.object({ kind: z.literal("chat.check.updated"), check: CheckProposalSchema }),
  z.object({ kind: z.literal("rebase.status"), taskId: z.string(), status: BranchRebaseStatusSchema.nullable() }),
  z.object({ kind: z.literal("skills.changed") }),
  z.object({ kind: z.literal("skill.install"), request: SkillInstallRequestSchema }),
  z.object({ kind: z.literal("vault.config.updated"), config: VaultConfigSchema }),
  z.object({ kind: z.literal("vault.sync.updated"), sync: VaultSyncRecordSchema })
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

/** Resume by reference to stored messages and checked skill copies, never by replaying raw CLI output. */
export const PendingTurnSchema = z.strictObject({
  pauseId: z.string().min(1),
  attemptPid: z.number().int().positive().optional(),
  /** Process creation time reported by the OS, in Unix milliseconds. */
  attemptStartedAt: z.number().int().positive().optional(),
  messageId: z.string().min(1).nullable(),
  reportTaskId: z.string().min(1).nullable(),
  dispatchedTaskIds: z.array(z.string().min(1)),
  skills: z.array(SkillRefSchema.extend({ hash: z.string().min(1) })),
  /** The message already waiting when a report turn began. The report does not send it. */
  keptQueued: QueuedChatMessageSchema.optional()
}).refine((turn) => (turn.messageId === null) !== (turn.reportTaskId === null));
export type PendingTurn = z.infer<typeof PendingTurnSchema>;

export const TaskContinuationSchema = z.strictObject({
  pauseId: z.string().min(1),
  runId: z.string().min(1).nullable(),
  checkpointId: z.string().min(1).nullable(),
  commentId: z.string().min(1).nullable(),
  // The 4000-character limit applies before storage. Redaction can expand a short secret.
  instructions: z.array(z.string())
});
export type TaskContinuation = z.infer<typeof TaskContinuationSchema>;

export const AccountLoginAdapterSchema = z.enum(["claude-code", "codex-cli"]);
export type AccountLoginAdapter = z.infer<typeof AccountLoginAdapterSchema>;

export const StartAccountLoginInputSchema = z.object({
  adapter: AccountLoginAdapterSchema,
  label: z.string().trim().min(1).max(60)
});
export type StartAccountLoginInput = z.infer<typeof StartAccountLoginInputSchema>;

export const AccountLoginStatusSchema = z.enum(["running", "verifying", "succeeded", "failed", "cancelled"]);
export type AccountLoginStatus = z.infer<typeof AccountLoginStatusSchema>;

export const AccountLoginStartResponseSchema = z.object({
  loginId: z.string(),
  accountId: z.string(),
  adapter: AccountLoginAdapterSchema,
  label: z.string()
});
export type AccountLoginStartResponse = z.infer<typeof AccountLoginStartResponseSchema>;

export const AccountLoginWsMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output"), data: z.string() }),
  z.object({
    type: z.literal("status"),
    status: AccountLoginStatusSchema,
    account: z.object({
      id: z.string(),
      label: z.string(),
      adapter: AccountLoginAdapterSchema
    }).optional(),
    warning: z.string().optional(),
    error: z.string().optional()
  })
]);
export type AccountLoginWsMessage = z.infer<typeof AccountLoginWsMessageSchema>;
