import type { BrowserWindowConstructorOptions } from "electron";

/** The app draws its own title bar. The colors and the height match renderer/index.css and TitleBar. */
export function windowChrome(platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  return {
    minWidth: 900,
    titleBarStyle: "hidden",
    ...(platform === "darwin" ? {} : { titleBarOverlay: { color: "#131316", symbolColor: "#EDEDF0", height: 36 } })
  };
}
