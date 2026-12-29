import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { domMax, LazyMotion } from "motion/react";
import "@fontsource-variable/inter";
import "./index.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LazyMotion features={domMax} strict>
      <App />
    </LazyMotion>
  </StrictMode>
);
