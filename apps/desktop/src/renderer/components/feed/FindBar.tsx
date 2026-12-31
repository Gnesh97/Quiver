import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { matchBlocks } from "../../lib/find-text";
import { Button } from "../ui/button";

function findRanges(container: HTMLElement, query: string): Range[] {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  const blocks = nodes.map((node) => node.parentElement?.closest("p,li,pre,h1,h2,h3,h4,h5,h6,td,th,button:not([data-inline]),blockquote,div"));

  return matchBlocks(nodes.map((node) => node.data), blocks, query).map(({ start, end }) => {
    const range = document.createRange();
    range.setStart(nodes[start.chunk]!, start.offset);
    range.setEnd(nodes[end.chunk]!, end.offset);
    return range;
  });
}

const none: Range[] = [];

export function FindBar({ container, onClose }: { container: HTMLElement; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState({ query: "", ranges: none });
  const [index, setIndex] = useState(0);
  // Until the new query is searched, the matches of the last one are not shown or scrolled to.
  const ranges = found.query === query ? found.ranges : none;
  const current = ranges[index];
  const shown = useRef("");

  useLayoutEffect(() => {
    const previous = document.activeElement;
    input.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    if (!query) {
      setFound({ query, ranges: none });
      return;
    }
    const refresh = () => {
      const matches = findRanges(container, query);
      setFound({ query, ranges: matches });
      setIndex((value) => value < matches.length ? value : 0);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [container, query]);

  useLayoutEffect(() => {
    if (!ranges.length) return;
    CSS.highlights.set("chat-find", new Highlight(...ranges));
    return () => { CSS.highlights.delete("chat-find"); };
  }, [ranges]);

  useLayoutEffect(() => {
    if (!current) return;
    const highlight = new Highlight(current);
    highlight.priority = 1;
    CSS.highlights.set("chat-find-current", highlight);
    const remove = () => { CSS.highlights.delete("chat-find-current"); };
    // The feed changes while the lead works. Scroll only to a new match, or the reader is pulled back every second.
    const target = index + " " + query;
    if (shown.current === target) return remove;
    shown.current = target;
    const match = current.getBoundingClientRect();
    const viewport = container.getBoundingClientRect();
    if (match.top < viewport.top || match.bottom > viewport.bottom) {
      container.scrollTop += match.top - viewport.top - (container.clientHeight - match.height) / 2;
    }
    // A long line of a code block has its own sideways scroll.
    for (let box = current.startContainer.parentElement; box && box !== container; box = box.parentElement) {
      if (box.scrollWidth <= box.clientWidth) continue;
      const hit = current.getBoundingClientRect();
      const frame = box.getBoundingClientRect();
      if (hit.left < frame.left || hit.right > frame.right) box.scrollLeft += hit.left - frame.left - (box.clientWidth - hit.width) / 2;
    }
    return remove;
  }, [container, current]);

  function move(step: number) {
    if (ranges.length) setIndex((index + step + ranges.length) % ranges.length);
  }

  return (
    <div
      role="search"
      className="flex items-center gap-1 border-b bg-background px-3 py-2"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <input
        ref={input}
        aria-label="Find in conversation"
        placeholder="Find in conversation"
        className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 text-sm focus-visible:outline-ring"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setIndex(0);
          shown.current = "";
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span role="status" className="whitespace-nowrap px-2 text-xs tabular-nums">
        {current ? index + 1 : 0} of {ranges.length}
      </span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous match" disabled={!current} onClick={() => move(-1)}>
        <ChevronUp />
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Next match" disabled={!current} onClick={() => move(1)}>
        <ChevronDown />
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Close search" onClick={onClose}>
        <X />
      </Button>
    </div>
  );
}
