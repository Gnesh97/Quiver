import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IgorAvatar } from "./IgorAvatar";

vi.mock("../../assets/igor", () => ({
  posterUrl: "/poster.png",
  clipUrls: { "idle.webm": "/idle.webm" },
  manifest: {
    idle: { mode: "loop", file: "idle.webm", durationMs: 1000, nextState: null },
    greeting_wave: { mode: "one-shot", file: "greeting_wave.webm", durationMs: 1000, nextState: "idle" }
  }
}));

function render(props: Partial<Parameters<typeof IgorAvatar>[0]> = {}) {
  return renderToStaticMarkup(createElement(IgorAvatar, {
    state: "idle", size: 44, reduceMotion: false, onEnded: () => {}, ...props
  }));
}

describe("IgorAvatar", () => {
  it.each([64, 84, 116])("contains and scales the poster and both video layers at %ipx", (size) => {
    const html = render({ size });
    expect(html).toMatch(new RegExp(`<span [^>]*overflow:hidden[^>]*width:${size}px;height:${size}px`));
    const layers = html.match(/<(?:img|video) [^>]*>/g) ?? [];
    expect(layers).toHaveLength(3);
    for (const layer of layers) {
      expect(layer).toContain("object-fit:contain");
      expect(layer).toContain("transform:scale(1.22)");
      expect(layer).toContain("transform-origin:50% 35%");
    }
  });

  it("mounts two inline muted slots and keeps a poster until a clip is ready", () => {
    const html = render();
    expect(html.match(/<video [^>]*>/g)).toEqual([
      expect.stringContaining('preload="auto"'),
      expect.stringContaining('preload="auto"')
    ]);
    expect(html.match(/muted=""/g)).toHaveLength(2);
    expect(html.match(/playsInline=""/g)).toHaveLength(2);
    expect(html).toContain('src="/poster.png"');
  });

  it("shows only the poster for a state whose clip is missing", () => {
    const html = render({ state: "greeting_wave", size: 68 });
    expect(html).toContain('data-igor-state="greeting_wave"');
    expect(html).toContain("width:68px;height:68px");
    expect(html).toContain('src="/poster.png"');
    expect(html).not.toContain("<video");
  });

  it("avoids mounting available videos with reduced motion enabled", () => {
    const html = render({ reduceMotion: true });
    expect(html).toContain('src="/poster.png"');
    expect(html).not.toContain("<video");
  });
});
