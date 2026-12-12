import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { applyFigureSize } from "./figure-size.js";
import { applyTheme } from "./theme.js";
import "./styles.css";

applyTheme();
// The answer pictures' limits (#332): always set, the defaults included — web-figure.css reads only these.
applyFigureSize();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// PWA (#13): offline shell only. Push notifications come with #34.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
