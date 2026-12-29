import { useEffect, useState } from "react";
import type { GithubEntitySummary } from "@acp/shared";
import {
  BookOpen,
  CheckCircle2,
  CircleDot,
  Clock,
  FileCode2,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Tag,
  XCircle,
  type LucideIcon
} from "lucide-react";
import { BlurSwap } from "@/components/ui/BlurSwap";
import type { EntityChipData } from "@/lib/entity-chips";
import { formatFileChipLabel } from "@/lib/file-links";
import { cn } from "@/lib/utils";

export interface EntityChipProps {
  entity: EntityChipData;
  summary?: GithubEntitySummary | null;
  parentSuffixByPath?: ReadonlyMap<string, string>;
  onOpenGithub?: (url: string) => void;
  onOpenFile?: (path: string, opts?: { line?: number; column?: number }) => void;
  onOpenVaultNote?: (path: string) => void;
}

const baseChipClass = "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 align-baseline font-mono text-[12px] leading-4 tabular-nums";
const interactiveChipClass = "cursor-pointer active:scale-[0.97] transition-[background-color,border-color,color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-none! active:transform-[scale(0.97)] focus-visible:outline-2 focus-visible:outline-ring";
const emptyParentSuffixes: ReadonlyMap<string, string> = new Map();

const neutral = "border-white/[0.10] bg-white/[0.04] text-foreground/85 hover:bg-white/[0.08]";
const ready = "border-ready/30 bg-ready/10 text-ready hover:bg-ready/15";
const merged = "border-merged/30 bg-merged/10 text-merged hover:bg-merged/15";
const failed = "border-failed/30 bg-failed/10 text-failed hover:bg-failed/15";

type Status = GithubEntitySummary["status"];
type Appearance = [icon: LucideIcon, color: string];

const statusLabel: Partial<Record<Status, string>> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  draft: "Draft",
  success: "Passed",
  failure: "Failed",
  pending: "Running",
  published: "Published"
};

const pullRequestAppearance: Partial<Record<Status, Appearance>> = {
  open: [GitPullRequest, ready],
  merged: [GitMerge, merged],
  closed: [GitPullRequestClosed, failed],
  draft: [GitPullRequestDraft, "border-white/[0.10] bg-white/[0.04] text-muted-foreground hover:bg-white/[0.08]"]
};

const runAppearance: Partial<Record<Status, Appearance>> = {
  success: [CheckCircle2, ready],
  failure: [XCircle, failed],
  pending: [Clock, "border-working/30 bg-working/10 text-working hover:bg-working/15"]
};

function githubAppearance(kind: GithubEntitySummary["kind"], status: Status): Appearance {
  switch (kind) {
    case "pr": return pullRequestAppearance[status] ?? [GitPullRequest, neutral];
    case "issue": return [CircleDot, status === "open" ? ready : status === "closed" ? merged : neutral];
    case "release": return [Tag, neutral];
    case "run": return runAppearance[status] ?? [Clock, neutral];
    case "commit": return [GitCommitHorizontal, neutral];
  }
}

export function EntityChip({
  entity,
  summary,
  parentSuffixByPath = emptyParentSuffixes,
  onOpenGithub,
  onOpenFile,
  onOpenVaultNote
}: EntityChipProps) {
  const [copy, setCopy] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(null), 1400);
    return () => clearTimeout(timer);
  }, [copy]);

  let label: string;
  let title: string;
  let appearance: Appearance;
  let onClick: (() => void) | undefined;

  if (entity.kind === "file") {
    const { path, line, column, isVault } = entity;
    label = formatFileChipLabel(entity, parentSuffixByPath);
    title = [path, line, column].filter((part) => part != null).join(":");
    appearance = isVault === true
      ? [BookOpen, "border-attention/25 bg-attention/10 text-attention hover:bg-attention/15"]
      : [FileCode2, "border-white/[0.10] bg-white/[0.04] text-foreground/90 hover:bg-white/[0.08]"];
    if (isVault === true && onOpenVaultNote) {
      onClick = () => onOpenVaultNote(path);
    } else if (onOpenFile) {
      onClick = () => onOpenFile(path, { line, column });
    }
  } else {
    const status = summary?.status ?? "unknown";
    const url = summary?.url ?? entity.url;
    label = summary?.label ?? entity.label;
    title = [summary?.title, statusLabel[status], summary?.meta].filter(Boolean).join(" · ") || label;
    appearance = githubAppearance(entity.kind, status);
    if (url && onOpenGithub) {
      onClick = () => onOpenGithub(url);
    }
  }

  const copyText = entity.kind === "commit" && !onClick ? entity.sha || entity.label : null;
  const copied = copy?.text === copyText;
  if (copyText) {
    onClick = () => void navigator.clipboard?.writeText(copyText).then(
      () => setCopy({ text: copyText }),
      () => {}
    );
    title = "Copy commit ID";
  }

  const [Icon, color] = appearance;
  const className = cn(baseChipClass, color, onClick && interactiveChipClass);
  const content = (
    <>
      <Icon size={12} className="shrink-0" aria-hidden="true" />
      {copyText ? (
        <BlurSwap className="min-w-0" valueKey={copied ? "copied" : "label"}>
          <span className="truncate">{copied ? "Copied" : label}</span>
        </BlurSwap>
      ) : <span className="truncate">{label}</span>}
    </>
  );

  return onClick
    ? <button type="button" className={className} title={title} onClick={onClick}>{content}</button>
    : <span className={className} title={title}>{content}</span>;
}
