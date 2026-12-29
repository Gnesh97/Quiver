import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  const asideRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggers = useRef(new Map<InspectorTab, HTMLButtonElement>());
  const [clipPath, setClipPath] = useState("inset(0 100% 0 0 round 7px)");
  const [resizing, setResizing] = useState(false);

  useEffect(() => {
    if (asideRef.current) asideRef.current.inert = !props.open;
  }, [props.open]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const active = triggers.current.get(props.tab);
    if (!list || !active) return;

    function measure() {
      if (!list || !active || !list.offsetWidth) return;
      // The overlay starts inside the list's border and padding.
      const inset = parseFloat(getComputedStyle(list).paddingLeft);
      const width = list.offsetWidth - 2 * (list.clientLeft + inset);
      if (width <= 0) return;
      const left = active.offsetLeft - inset;
      const leftPct = 100 * left / width;
      const rightPct = 100 * (width - left - active.offsetWidth) / width;
      setClipPath(`inset(0 ${rightPct}% 0 ${leftPct}% round 7px)`);
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    for (const trigger of triggers.current.values()) observer.observe(trigger);
    return () => observer.disconnect();
  }, [props.tab, props.hasNotices]);

  function tabLabel(value: InspectorTab, label: string) {
    return (
      <span className="inline-flex items-center gap-1.5">
        {label}
        {value === "checks" && props.hasNotices && <span role="img" aria-label="Has notices" className="size-1.5 rounded-full bg-attention" />}
      </span>
    );
  }

  return (
    <aside ref={asideRef} aria-label="Changes" data-open={props.open} aria-hidden={!props.open || undefined}
      style={{ width: props.open ? props.width : 0, ...(resizing ? { transition: "none" } : {}) }}
      className={cn("q-panel-slide flex min-h-0 shrink-0 bg-frame", props.overlay && "absolute inset-y-0 right-0 z-20 shadow-2xl")}>
      <div style={{ width: props.width, minWidth: props.width }} className="flex min-h-0 shrink-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          <ResizeHandle width={props.width} onResize={props.onResize} onResizingChange={setResizing} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col p-1.5 pl-0">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden rounded-[10px] border border-white/[0.08] bg-surface p-2 surface-highlight">
              <Tabs value={props.tab} onValueChange={(value) => props.onTabChange(value as InspectorTab)} className="flex min-h-0 flex-1 flex-col">
                <TabsList ref={listRef} className="relative w-full rounded-lg border border-white/[0.06] bg-frame/70 p-0.5">
                  {TABS.map(([value, label]) => (
                    <TabsTrigger
                      key={value}
                      value={value}
                      ref={(node) => {
                        if (node) triggers.current.set(value, node);
                        else triggers.current.delete(value);
                      }}
                      className="overflow-visible bg-transparent text-muted-foreground hover:text-foreground data-active:bg-transparent data-active:text-muted-foreground dark:data-active:bg-transparent dark:data-active:border-transparent dark:data-active:text-muted-foreground data-active:shadow-none transition-[color,transform] duration-[140ms] ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] active:scale-none! active:transform-[scale(0.97)]"
                    >
                      {tabLabel(value, label)}
                    </TabsTrigger>
                  ))}
                  <div aria-hidden="true" style={{ clipPath }}
                    className="q-clip-tabs-overlay pointer-events-none absolute inset-0.5 flex items-center rounded-[7px] bg-elevated surface-highlight">
                    {TABS.map(([value, label]) => (
                      <span key={value} aria-hidden="true"
                        className="inline-flex flex-1 items-center justify-center whitespace-nowrap border border-transparent px-1.5 py-0.5 text-sm font-medium text-foreground">
                        {tabLabel(value, label)}
                      </span>
                    ))}
                  </div>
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
        </div>
      </div>
    </aside>
  );
}
