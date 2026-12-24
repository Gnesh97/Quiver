import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8").toUpperCase();
const surfaces = ["#1B3C53", "#16324A", "#234C6A"];
const texts = ["#F5F1EE", "#C2D0DC", "#AFC2D2"];
const others = ["#2F5877", "#456882", "#D2C1B6", "#8CC4FF", "#F5BC62", "#6FD9A6", "#FFA3AE"];

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("theme tokens", () => {
  it("defines every token of the design system", () => {
    for (const hex of [...surfaces, ...texts, ...others]) expect(css).toContain(hex);
  });

  it("keeps text readable on every surface and on the primary button", () => {
    for (const text of texts) for (const surface of surfaces) expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#1B3C53", "#D2C1B6")).toBeGreaterThanOrEqual(4.5);
    // State colors are also used as text.
    for (const tone of ["#8CC4FF", "#F5BC62", "#6FD9A6", "#FFA3AE"]) for (const surface of surfaces) expect(contrast(tone, surface)).toBeGreaterThanOrEqual(4.5);
  });
});
