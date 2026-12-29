import type { ReactNode } from "react";
import { m } from "motion/react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SPRING_TAB } from "@/lib/motion";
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
    <aside aria-label="Changes" style={{ width: props.width }}
      className={cn("bg-frame min-h-0 shrink-0", props.open ? "flex" : "hidden", props.overlay && "absolute inset-y-0 right-0 z-20 shadow-2xl")}>
      <ResizeHandle width={props.width} onResize={props.onResize} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col p-1.5 pl-0">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden rounded-[10px] border border-white/[0.08] bg-surface p-2 surface-highlight">
          <Tabs value={props.tab} onValueChange={(value) => props.onTabChange(value as InspectorTab)} className="flex min-h-0 flex-1 flex-col">
            <TabsList className="w-full rounded-lg border border-white/[0.06] bg-frame/70 p-0.5">
              {TABS.map(([value, label]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="relative overflow-visible bg-transparent shadow-none data-active:bg-transparent dark:data-active:bg-transparent dark:data-active:border-transparent data-active:shadow-none"
                >
                  {props.tab === value && (
                    <m.span
                      layoutId="inspector-active-tab"
                      transition={SPRING_TAB}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-md bg-elevated surface-highlight"
                    />
                  )}
                  <span className="relative z-10 inline-flex items-center gap-1.5">
                    {label}
                    {value === "checks" && props.hasNotices && <span role="img" aria-label="Has notices" className="size-1.5 rounded-full bg-attention" />}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
            {TABS.map(([value]) => (
              <TabsContent key={value} value={value} forceMount className="flex min-h-0 flex-1 flex-col gap-2 data-[state=inactive]:hidden">
                {props.panels[value]}
              </TabsContent>
            ))}
          </Tabs>
          {props.drawer}
        </div>
      </div>
    </aside>
  );
}
