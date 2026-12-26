import mermaid from "mermaid";
import {
  CONFIG_REFUSED,
  errorText,
  FRAME_READY,
  FRAME_RENDER,
  FRAME_RESULT,
  MAX_SOURCE,
  MAX_SVG,
  mermaidConfig,
  prepareSource,
  svgForImage,
  type FrameResult,
  type SvgImage,
} from "../chat/mermaid-config.js";

/**
 * The diagram frame's bundle (#182): runs inside `<iframe sandbox="allow-scripts" src="/mermaid-frame">` — an
 * opaque origin that cannot make requests of its own (its CSP and boot script, apps/server/src/mermaid-frame.ts). The page's boot script ran this code
 * from the app's message and noted the app's origin. Here: answer the app's render requests, one at a time, with
 * the SVG text — measured and drawn in this frame's own DOM, never the app's.
 */
const appOrigin = (window as unknown as { __agentleeAppOrigin?: string }).__agentleeAppOrigin;
const host = document.getElementById("host") ?? document.body.appendChild(document.createElement("div"));
let busy = false;

const reply = (m: FrameResult) => parent.postMessage(m, appOrigin!);

window.addEventListener("message", (e: MessageEvent) => {
  if (!appOrigin || e.source !== parent || e.origin !== appOrigin) return;
  const d = e.data as { type?: unknown; id?: unknown; text?: unknown; dark?: unknown } | null;
  if (!d || d.type !== FRAME_RENDER || typeof d.id !== "number" || typeof d.dark !== "boolean") return;
  if (typeof d.text !== "string" || d.text.length > MAX_SOURCE || busy) return;
  const { id, text, dark } = d as { id: number; text: string; dark: boolean };
  busy = true;
  void (async () => {
    try {
      mermaid.initialize(mermaidConfig(dark));
      // mermaid's own reading of the source: any config it still finds (front matter, directives) is refused —
      // theme and security are the app's.
      const parsed = await mermaid.parse(text);
      if (parsed && Object.keys(parsed.config ?? {}).length)
        return reply({ type: FRAME_RESULT, id, error: CONFIG_REFUSED });
      const { svg } = await mermaid.render(`mmd-${id}`, text, host);
      reply({ type: FRAME_RESULT, id, svg });
    } catch (err) {
      reply({ type: FRAME_RESULT, id, error: errorText(err) });
    } finally {
      host.replaceChildren();
      document.getElementById(`dmmd-${id}`)?.remove();
      busy = false;
    }
  })();
});

if (appOrigin) parent.postMessage({ type: FRAME_READY }, appOrigin);

/**
 * PDF export (#183): one diagram, drawn in the drawing page of the export's own browser and asked for over DevTools
 * (apps/server/src/artifacts/diagrams.ts) — the app's cleaning, limits and config, the light theme. `text` is the source
 * as it was drawn. Null: the block stays code.
 */
export async function drawForExport(
  source: string,
  id: number,
): Promise<(SvgImage & { text: string }) | null> {
  const p = prepareSource(source);
  if (!p.ok || !p.text) return null;
  try {
    mermaid.initialize(mermaidConfig(false));
    const parsed = await mermaid.parse(p.text);
    if (parsed && Object.keys(parsed.config ?? {}).length) return null;
    const { svg } = await mermaid.render(`mmd-${id}`, p.text, host);
    const image = svg.length > MAX_SVG ? null : svgForImage(svg);
    return image && { ...image, text: p.text };
  } catch {
    return null;
  } finally {
    host.replaceChildren();
    document.getElementById(`dmmd-${id}`)?.remove();
  }
}
