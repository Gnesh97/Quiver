import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { clipUrls } from "../../../src/renderer/assets/igor";
import { IgorAvatar } from "../../../src/renderer/components/igor/IgorAvatar";
import loopUrl from "./loop.webm?url";
import oneShotUrl from "./one-shot.webm?url";
import corruptUrl from "./corrupt.webm?url";

Object.assign(clipUrls, {
  "idle.webm": loopUrl,
  "working_typing.webm": `${loopUrl}#working`,
  "reviewing.webm": corruptUrl,
  "greeting_wave.webm": oneShotUrl
});
delete clipUrls["waiting_approval.webm"];

const fixture = document.getElementById("fixture")!;
const root = createRoot(fixture);
let ended = 0;

function render(state: Parameters<typeof IgorAvatar>[0]["state"], reduceMotion = false) {
  flushSync(() => root.render(<IgorAvatar state={state} size={68} reduceMotion={reduceMotion} onEnded={() => {
    fixture.dataset.ended = String(++ended);
    queueMicrotask(() => render("idle"));
  }} />));
}

fixture.dataset.ended = "0";
window.addEventListener("igor-state", (event) => {
  const { state, reduceMotion } = (event as CustomEvent).detail;
  render(state, reduceMotion);
});
render("idle");
