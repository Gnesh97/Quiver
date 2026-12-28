import { useRef, useState } from "react";
import { selectionSchema, type ModelCatalog, type ModelSelection } from "@acp/shared";
import { ModelPicker } from "@/components/composer/ModelPicker";
import { Button } from "@/components/ui/button";
import { quotaNoticeText } from "@/lib/copy";

const AUTO: ModelSelection = { mode: "auto" };
type Action = () => Promise<boolean> | void;
type ModelAction = (selection: ModelSelection) => Promise<boolean> | void;

interface QuotaNoticeProps {
  notice: { kind: "warning" | "pause"; id: string };
  catalog: ModelCatalog;
  accountLabels?: Readonly<Record<string, string>>;
  value?: ModelSelection;
  busy?: boolean;
  onSwitch?: ModelAction;
  onDismiss?: Action;
  onContinue?: ModelAction;
}

export function QuotaNotice(props: QuotaNoticeProps) {
  return <NoticeContent key={`${props.notice.kind}:${props.notice.id}`} {...props} />;
}

function NoticeContent({ notice, catalog, accountLabels, value, busy, onSwitch, onDismiss, onContinue }: QuotaNoticeProps) {
  const [choice, setChoice] = useState<ModelSelection | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const pending = busy || submitting;

  async function submit(action: Action) {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      return await action();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  if (notice.kind === "warning") {
    return (
      <section aria-label="Quota warning" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-attention/40 bg-card px-3 py-2">
        <p role="status" className="min-w-0 flex-1 basis-56 text-xs text-attention">{quotaNoticeText("warning")}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {onSwitch && <ModelPicker label="Switch model" value={value ?? AUTO} catalog={catalog} accountLabels={accountLabels}
            hideSummary disabled={pending} onChange={(next) => void submit(() => onSwitch(next))} />}
          {onDismiss && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void submit(onDismiss)}>Dismiss</Button>}
        </div>
      </section>
    );
  }

  const ready = choice && selectionSchema(catalog).safeParse(choice).success;
  return (
    <section aria-label="Quota reached" className="flex shrink-0 flex-col gap-2 rounded-lg border border-attention/40 bg-card p-3">
      <p role="status" className="text-sm text-attention">{quotaNoticeText("pause")}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ModelPicker label="Choose model" value={choice ?? AUTO} catalog={catalog} accountLabels={accountLabels}
          hideSummary={!choice} disabled={pending} onChange={setChoice} />
        <Button type="button" size="sm" disabled={pending || !ready || !onContinue} onClick={() => {
          if (!ready || !onContinue) return;
          void submit(() => onContinue(choice)).then((success) => { if (success) setChoice(null); });
        }}>
          {pending ? "Continuing..." : "Continue"}
        </Button>
      </div>
    </section>
  );
}
