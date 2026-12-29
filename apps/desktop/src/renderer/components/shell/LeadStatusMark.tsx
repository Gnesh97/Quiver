import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

export type LeadVisualState = "idle" | "working" | "waiting_approval" | "done";

export interface LeadStatusMarkProps {
  state: LeadVisualState;
  className?: string;
}

const labels = {
  idle: "Lead idle",
  working: "Lead working",
  waiting_approval: "Lead waiting for approval",
  done: "Lead finished",
};

const colors = {
  idle: "text-muted-foreground/55",
  working: "text-working",
  waiting_approval: "text-attention",
  done: "text-ready lead-mark-done",
};

export function LeadStatusMark({ state, className }: LeadStatusMarkProps) {
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    if (state !== "done") {
      setSettled(false);
      return;
    }

    const timer = setTimeout(() => setSettled(true), 180);
    return () => clearTimeout(timer);
  }, [state]);

  const visualState = state === "done" && settled ? "idle" : state;

  return (
    <svg
      width={20}
      height={20}
      viewBox="0 0 20 20"
      fill="none"
      role="img"
      aria-label={labels[state]}
      className={cn(colors[visualState], className)}
    >
      <title>{labels[state]}</title>
      <path
        d="M7 2.5h6L17.5 7v6L13 17.5H7L2.5 13V7Z"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
      <circle
        cx={10}
        cy={10}
        r={3}
        fill="currentColor"
        className={state === "working" ? "lead-mark-working" : undefined}
      />
    </svg>
  );
}
