import type { ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { ResizeHandle } from "./ResizeHandle";

export type InspectorTab = "diff" | "checks" | "history" | "notes";

const TABS: [InspectorTab, string][] = [["diff", "Diff"], ["checks", "Checks & Review"], ["history", "History"], ["notes", "Notes"]];

interface InspectorProps {
  open: boolean;
  overlay: boolean;
  width: number;
  onResize: (width: number) => void;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  /** Something in Checks & Review needs a look. */
  hasNotices: boolean;
  panels: Record<InspectorTab, ReactNode>;
  drawer: ReactNode;
}

/** Stays mounted while closed, so a typed diff comment and the terminal session survive. */
export function Inspector(props: InspectorProps) {
  return (
    <aside aria-label="Changes" data-open={props.open} aria-hidden={!props.open || undefined} inert={!props.open}
      style={{ width: props.open ? props.width : 0 }}
      className={cn("q-panel-slide relative z-1 min-h-0 shrink-0 [--panel-offset:16px]", props.overlay && "absolute inset-y-0 right-0 z-20")}>
      <div style={{ width: props.width }}
        className={cn("absolute inset-y-0 right-0 flex min-h-0 flex-col gap-2 border-l border-white/[0.08] bg-surface p-2", props.overlay && "shadow-2xl")}>
        <div className="absolute inset-y-0 -left-px z-10 flex *:bg-transparent">
          <ResizeHandle width={props.width} onResize={props.onResize} />
        </div>
        <Tabs value={props.tab} onValueChange={(value) => props.onTabChange(value as InspectorTab)} className="flex min-h-0 flex-1 flex-col">
          <TabsList className="w-full rounded-lg border border-white/[0.06] bg-frame/70 p-0.5">
            {TABS.map(([value, label]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="isolate bg-transparent text-muted-foreground hover:text-foreground data-active:bg-transparent data-active:shadow-none dark:data-active:bg-transparent dark:data-active:border-transparent before:absolute before:inset-0 before:-z-10 before:rounded-md before:bg-elevated before:opacity-0 before:surface-highlight before:transition-opacity before:duration-[140ms] before:ease-out data-active:before:opacity-100"
              >
                {label}
                {value === "checks" && props.hasNotices && <span role="img" aria-label="Has notices" className="size-1.5 rounded-full bg-attention" />}
              </TabsTrigger>
            ))}
          </TabsList>
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {TABS.map(([value]) => (
              <TabsContent key={value} value={value} forceMount data-open={props.tab === value} inert={props.tab !== value}
                className="q-tab-panel q-disclosure-content flex min-h-0 flex-1 flex-col gap-2">
                {props.panels[value]}
              </TabsContent>
            ))}
          </div>
        </Tabs>
        {props.drawer}
      </div>
    </aside>
  );
}
