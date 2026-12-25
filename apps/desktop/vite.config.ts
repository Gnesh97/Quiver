import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/** What the renderer is compiled from, so that the installer can carry the licenses (scripts/stage-sidecar.mjs). */
const bundledModules: Plugin = {
  name: "bundled-modules",
  generateBundle() {
    // Outside dist/, which is packaged: the ids are paths of the build machine.
    const out = new URL("../../build/", import.meta.url);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(new URL("bundled-modules.json", out), JSON.stringify([...this.getModuleIds()]));
  }
};

export default defineConfig({
  plugins: [react(), tailwindcss(), bundledModules],
  base: "./",
  resolve: { alias: { "@": fileURLToPath(new URL("./src/renderer", import.meta.url)) } },
  build: {
    outDir: "dist/renderer",
    emptyOutDir: true
  }
});
