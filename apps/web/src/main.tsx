import "./zod-csp.js";

import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/jetbrains-mono";

/* Deterministic CSS cascade order: tokens -> primitives -> shell -> domain views -> modals */
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./styles/shell.css";
import "./styles/login.css";
import "./styles/camera.css";
import "./styles/printers.css";
import "./styles/tables.css";
import "./styles/detail.css";
import "./styles/upload.css";
import "./styles/admin.css";
import "./styles/profile.css";
import "./styles/queue.css";
import "./styles/modals.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initFontScale } from "./lib/font-scale.js";

initFontScale();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element in index.html");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
