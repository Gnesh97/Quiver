import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useComposerPopover } from "@/lib/composer-popover";
import { mentionQuery, takeMention } from "@/lib/mention";

const LIST_ID = "file-menu";
const optionId = (index: number) => `${LIST_ID}-${index}`;

export function useFileMenu({ box, value, search, onPick }: {
  box: RefObject<HTMLTextAreaElement | null>;
  value: string;
  search: (query: string) => Promise<string[]>;
  onPick: (path: string, result: { text: string; caret: number }) => void;
}) {
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [matches, setMatches] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [visible, setVisible] = useComposerPopover("files");
  const mention = caret === null ? null : mentionQuery(value, caret);
  if (dismissed !== null && mention?.start !== dismissed) setDismissed(null);
  const query = mention?.start === dismissed ? undefined : mention?.query;

  // A parent render can replace the callback while the same query is pending.
  const searchFiles = useRef(search);
  useLayoutEffect(() => {
    searchFiles.current = search;
  }, [search]);

  useLayoutEffect(() => {
    setMatches([]);
    setIndex(0);
    if (query === undefined) return;
    setVisible(true);
    return () => setVisible(false);
  }, [query, mention?.start, setVisible]);

  useEffect(() => {
    if (!visible || query === undefined) return;
    let active = true;
    searchFiles.current(query).then(
      paths => { if (active) setMatches(paths); },
      () => { if (active) setVisible(false); },
    );
    return () => { active = false; };
  }, [visible, query, mention?.start, setVisible]);

  const open = visible && matches.length > 0;
  const readCaret = () => {
    const el = box.current;
    setCaret(el && el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  };
  const pick = (path: string) => {
    if (!open || !mention || caret === null) return;
    setDismissed(mention.start);
    onPick(path, takeMention(value, mention.start, caret, path));
  };

  function onKeyDown(event: KeyboardEvent): boolean {
    if (!visible || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if (event.key === "Escape") {
      setDismissed(mention!.start);
      event.stopPropagation();
    } else if (!open) return false;
    else if (event.key === "ArrowDown") setIndex((index + 1) % matches.length);
    else if (event.key === "ArrowUp") setIndex((index + matches.length - 1) % matches.length);
    else if (event.key === "Enter") pick(matches[index]!);
    else return false;
    event.preventDefault();
    return true;
  }

  return {
    open, matches, index: open ? index : -1, pick, onKeyDown,
    boxProps: {
      onSelect: readCaret,
      onFocus: readCaret,
      onBlur: () => setCaret(null),
      "aria-autocomplete": "list" as const,
      ...(open && {
        role: "combobox",
        "aria-expanded": true,
        "aria-haspopup": "listbox" as const,
        "aria-controls": LIST_ID,
        "aria-activedescendant": optionId(index),
      }),
    },
  };
}

export function FileMenu({ menu, anchor }: { menu: ReturnType<typeof useFileMenu>; anchor: RefObject<HTMLElement | null> }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [menu.index, menu.matches.length]);

  return (
    <Popover open={menu.open}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
      <PopoverContent
        ref={list} id={LIST_ID} role="listbox" aria-label="Files" side="top"
        className="composer-pop max-h-[min(18rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) min-w-72 p-1"
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        onMouseDown={event => event.preventDefault()}>
        {menu.matches.map((path, index) => (
          <div key={path} id={optionId(index)} role="option" aria-selected={index === menu.index}
            onClick={() => menu.pick(path)}
            className="flex cursor-pointer items-baseline gap-3 rounded-md px-2.5 py-1.5 text-[13px] hover:bg-accent/50 aria-selected:bg-accent">
            <span className="min-w-0 truncate font-medium">{path}</span>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
