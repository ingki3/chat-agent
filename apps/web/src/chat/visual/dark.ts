import { useSyncExternalStore } from "react";

/** Dark mode: the app's choice (`data-theme`) or the system's — what drawings of the page follow (#182, #265). */
const DARK_QUERY = "(prefers-color-scheme: dark)";
function isDark(): boolean {
  const t = document.documentElement.getAttribute("data-theme");
  if (t === "dark") return true;
  if (t === "light") return false;
  return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches;
}
function subscribeDark(onChange: () => void) {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const mq = typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : null;
  mq?.addEventListener("change", onChange);
  return () => {
    mo.disconnect();
    mq?.removeEventListener("change", onChange);
  };
}
export const useDark = () => useSyncExternalStore(subscribeDark, isDark, () => false);
