import type { DeckStyle } from "@agentlee/shared";
import { deckStyle, layOut } from "./deck-style.js";
import { MARKDOWN_STYLE, markdownHtml } from "./markdown.js";
import { page } from "./serve.js";
import { VISUAL_STYLE } from "./visual.js";

/**
 * A deck (#478): one Markdown text a slide, as one HTML page the server lays out — the model writes no page of its own.
 * Here what every style (#591, `deck-style.ts`) has: the paging, the drawings' height, the pages on paper.
 */
const DECK_STYLE =
  "html,body{height:100%}body{padding:0;display:flex;flex-direction:column}" +
  "main{flex:1;min-height:0;display:flex;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;scrollbar-width:none;outline:0}" +
  "section.md{flex:0 0 100%;box-sizing:border-box;max-width:none;margin:0;overflow-y:auto;scroll-snap-align:start;scroll-snap-stop:always;display:flex;font-size:clamp(17px,min(2.2vw,3.9vh),40px)}" +
  ".in{width:100%;max-width:44em;margin:0 auto;box-sizing:border-box}section:first-child .in{margin:auto}" +
  ".md h2{margin:0 0 .6em}.md li{margin:.25em 0}" +
  ".md code{font-size:.85em}.md :is(th,td)[align=right]{text-align:right}" +
  // The narrow drawing at every width: its letters are twice as large in the same height.
  ".vz-w{display:none}.vz-n{display:block}.vz svg{--c:60vh;width:100%;max-height:var(--c)}@media print{.vz svg{max-height:4.6in}}" +
  // Horizontal bars, a waterfall, a heatmap, a dumbbell and a 100% stack grow with their rows: up to the drawing's own height, where its letters are 11px, and 1800px.
  "@media screen{:is([data-chart=hbar],[data-chart=waterfall],[data-chart=heatmap],[data-chart=dumbbell],[data-chart=stacked100]) svg{max-height:max(var(--c),min(var(--h),1800px))}}" +
  "nav{display:flex;align-items:center;justify-content:center;gap:16px;padding:6px;font-size:14px}nav[hidden]{display:none}" +
  "nav button{font:inherit;font-size:20px;min-width:56px;height:40px;border:1px solid #8886;border-radius:10px;background:none;color:inherit;cursor:pointer}nav button:disabled{opacity:.35}" +
  // The PNG export's window is 100px high: every slide under the other, a chart as high as fits one under its heading.
  "@media screen and (max-height:160px){html,body{height:auto}main{display:block;overflow:visible}section.md{min-height:450px;border-bottom:1px solid #8886;font-size:20px}.vz svg{--c:300px}nav{display:none}}" +
  "@page{size:13.333in 7.5in;margin:0}" +
  "@media print{html,body{height:auto;display:block}main{display:block;overflow:visible}nav{display:none}" +
  "section.md{display:block;overflow:visible;font-size:26px;break-after:page;position:relative}section.md:last-child{break-after:auto}" +
  ".in{max-width:none;box-decoration-break:clone;-webkit-box-decoration-break:clone}.md :is(tr,li,h2){break-inside:avoid}.md h2{break-after:avoid}}";

// A new height alone (a phone's address bar, its keyboard) moves nothing: a swipe may be on its way.
const DECK_SCRIPT = `(function(){var m=document.querySelector("main"),n=document.querySelector("nav"),b=n.querySelectorAll("button"),o=n.querySelector("output"),c=m.children.length,i=0,w=m.clientWidth;
function show(){o.textContent=(i+1)+" / "+c;b[0].disabled=i===0;b[1].disabled=i===c-1}
function go(k){i=Math.max(0,Math.min(c-1,k));m.scrollLeft=i*m.clientWidth;show()}
m.addEventListener("scroll",function(){if(w&&m.clientWidth===w){i=Math.round(m.scrollLeft/w);show()}});
addEventListener("resize",function(){if(m.clientWidth!==w){w=m.clientWidth;go(i)}});
b[0].onclick=function(){go(i-1)};b[1].onclick=function(){go(i+1)};
addEventListener("keydown",function(e){if(e.altKey||e.ctrlKey||e.metaKey)return;var k=e.key,on=e.target.closest&&e.target.closest("button,summary,a");
var t=k==="ArrowRight"||k==="PageDown"||(k===" "&&!on)?i+1:k==="ArrowLeft"||k==="PageUp"?i-1:k==="Home"?0:k==="End"?c-1:-9;
if(t===-9)return;e.preventDefault();go(t)});
n.hidden=false;show()})()`;

/**
 * One slide's Markdown as the server's HTML (its text escaped, so these are the renderer's own marks): a link opens a
 * new tab — in the app's frame that is refused, so a tap never replaces the deck — and no `xmlns` address, which
 * inline SVG and MathML do not need and the public link's check would list as an outside site. A chart's narrow drawing
 * says how high it is (`--h`), for the style above.
 */
const slideHtml = (markdown: string) =>
  markdownHtml(markdown)
    .replaceAll('<a href="', '<a target="_blank" rel="noreferrer" href="')
    .replace(/viewBox="0 0 360 (\d+)"/g, '$& style="--h:$1px"')
    .replace(/ xmlns="http:\/\/www\.w3\.org\/[^"]*"/g, "");

/** `data-style` on `main` says which style made it: a change without one goes on in it (`styleOf`, store.ts). */
export function deckHtml(title: string, slides: readonly string[], style: DeckStyle = "basic"): string {
  const { css } = deckStyle(style);
  const sections = layOut(style, slides.map(slideHtml))
    .map((s, i) => `<section class="md" aria-label="${i + 1} / ${slides.length}">${s}</section>`)
    .join("");
  return page(
    title,
    `<style>${MARKDOWN_STYLE}${VISUAL_STYLE}${DECK_STYLE}${css}</style><main tabindex="0" class="st st-${style}" data-style="${style}">${sections}</main><nav hidden aria-label="장 넘기기"><button type="button" aria-label="이전 장">‹</button><output>1 / ${slides.length}</output><button type="button" aria-label="다음 장">›</button></nav><script>${DECK_SCRIPT}</script>`,
  );
}
