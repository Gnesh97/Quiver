/// <reference types="vite/client" />

export { default as manifest } from "./manifest.json";
export { default as posterUrl } from "./poster.png?url";

const files = import.meta.glob<string>("./*.webm", { eager: true, query: "?url", import: "default" });
export const clipUrls = Object.fromEntries(
  Object.entries(files).map(([path, url]) => [path.slice(2), url])
);
