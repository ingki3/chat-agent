import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { MAP_FRAME_PATH, MAP_MESSAGES } from "@agentlee/shared";

/**
 * The map frame (#362): the page `<iframe sandbox="allow-scripts" src="/map-frame">` loads to draw a place list's
 * numbered pins on a Naver map, away from the app's document — the mermaid frame's model (mermaid-frame.ts) with the
 * exceptions agreed for this frame only (#362 spec v2; docs/decisions/isolation.md "지도 프레임 (#362)"):
 *
 * - its scripts, pictures, styles, fonts and connections may go to Naver's map hosts — and only to them
 *   (`NAVER_MAP_HOSTS`; #367 B2 and B4: `connect-src` is those hosts, not `'none'`);
 * - Naver's map script is the provider's current one: no version pin, no integrity check (principle S7's exception —
 *   pin it once the provider offers a fixed version);
 * - the client id (`NCP_MAPS_CLIENT_ID`) is in the page: a key the browser sees by design (#367 B1's exception),
 *   which Naver lets work only from the service URLs registered with it. It is never a known secret (that would mask
 *   it out of this page) and never logged.
 *
 * Everything else is the mermaid frame's: `sandbox allow-scripts` (an opaque origin even if opened on its own — no
 * cookies, storage or DOM of the app, no popups, no top-level navigation, no forms), no frames, workers or objects,
 * `webrtc 'block'` and every `RTC…` constructor removed by the boot script before any other script runs, no DNS
 * prefetch, only our pages may frame it, and a second policy that admits no external script but the map script
 * hosts. Navigating itself elsewhere is the app's policy to refuse (production: `frame-src` falls to `'self'`); the
 * development server sends no app policy (the same remaining path as the mermaid frame).
 *
 * The page holds no data. The app posts it the pins only — the list's numbers and coordinates, never names,
 * addresses or the search words — and it answers with one of four states: `ready`, `loaded`, `failed`,
 * `unavailable` (no client id configured). It reads the client id from its own `data-sdk` (the script's address), so
 * its boot script — allowed by hash — is the same whatever the id.
 */
export { MAP_FRAME_PATH, MAP_MESSAGES };
/** The scripted stand-in of Naver's map script (FAKE_MAP_SDK=1 with FAKE_RUNTIME=1: the e2e run, local tries). */
export const FAKE_MAP_SDK_PATH = "/map-frame/fake-sdk.js";

/**
 * Naver Maps JavaScript API v3 — the address and the key parameter's name are to be confirmed against the provider's
 * documents at the hand check (#362 C14).
 */
export const NAVER_MAP_SCRIPT = "https://oapi.map.naver.com/openapi/v3/maps.js";
export const NAVER_MAP_KEY_PARAM = "ncpKeyId";

/**
 * The hosts the map frame may reach, by directive — named hosts only, never a wildcard (#362 round 1): the map
 * script's own host (`oapi.map.naver.com` — the script, its key check), the host of the map's style and background
 * (`nrbe.pstatic.net` — the style comes as a script (JSONP), the tiles as pictures; #419), and for pictures two more
 * of Naver's static hosts (`map.pstatic.net`, and `ssl.pstatic.net` for its controls and logo). Styles are inline
 * only; fonts and other connections none.
 *
 * `nrbe.pstatic.net` was added on the provider's own script, which names it, not on its documents, which do not (a
 * user decision for this host alone, #419). Otherwise a host is added here only once the provider's documents confirm
 * what the hand check (C14, `docs/ops.md` §58.1 step 9) read in the browser console's CSP violation lines — exactly
 * that host, never a wider pattern — together with the test's own expected list
 * (`apps/server/test/map-frame.test.ts`). Until then a missing host costs the map, never the list (the app shows
 * the list and its links whatever the frame does).
 */
export const NAVER_MAP_HOSTS = {
  script: ["https://oapi.map.naver.com", "https://nrbe.pstatic.net"],
  style: [],
  img: [
    "https://oapi.map.naver.com",
    "https://map.pstatic.net",
    "https://ssl.pstatic.net",
    "https://nrbe.pstatic.net",
  ],
  connect: ["https://oapi.map.naver.com"],
  font: [],
} as const satisfies Record<string, readonly string[]>;

export type Hosts = { [K in keyof typeof NAVER_MAP_HOSTS]: readonly string[] };

/**
 * `loaded` is said when the map's first background tile has arrived — the browser's own `load` of a picture of at least
 * a tile's size (256 px) inside the map's box (#419). Neither a made map object nor the script's events prove a map:
 * without its style the object is made and nothing more happens (no `init`), and `tilesloaded` counts a refused tile as
 * a loaded one. Tiles are asked for only after the style arrived, so one tile proves both; the script's other pictures
 * (logo, buttons, the 1 px stand-in of a failed tile) are far smaller. Listened to (capture: `load` does not bubble)
 * before the map is made, so none is missed; one tile is enough — a slow last one does not cost a good map. No tile:
 * nothing is said, and the app's own time runs out.
 *
 * Two pins or more are fitted with 48 px on every side (#429): a pin takes 22 px by its point, so without room one at
 * the edge is cut.
 */
const BOOT = `(function(){var w=window;Object.getOwnPropertyNames(w).forEach(function(n){if(/^(webkit|moz)?RTC/.test(n)){try{Object.defineProperty(w,n,{value:undefined,writable:false,configurable:false});}catch(e){}}});var el=document.getElementById("map"),sdk=el.getAttribute("data-sdk"),started=false,state="",map=null;function post(t){parent.postMessage({type:"agentlee:map-"+t},"*");}if(!sdk){post("unavailable");return;}function fail(){if(state==="failed")return;state="failed";post("failed");}w.navermap_authFailure=fail;function move(on,o){o.draggable=on;o.pinchZoom=on;o.zoomControl=on;o.keyboardShortcuts=on;o.disableDoubleTapZoom=!on;o.disableDoubleClickZoom=!on;o.disableTwoFingerTapZoom=!on;return o;}function ok(p){return !!p&&typeof p.n==="number"&&p.n>=1&&p.n<=5&&Math.floor(p.n)===p.n&&typeof p.lat==="number"&&typeof p.lng==="number"&&isFinite(p.lat)&&isFinite(p.lng)&&p.lat>=33&&p.lat<=39&&p.lng>=124&&p.lng<=132;}function draw(d){var pins=Array.isArray(d.pins)?d.pins.filter(ok).slice(0,5):[];if(!pins.length){fail();return;}var s=document.createElement("script");s.src=sdk;s.onerror=fail;s.onload=function(){if(state)return;try{var nm=w.naver&&w.naver.maps;if(!nm){fail();return;}var drag=d.drag===true,lo=[90,180],hi=[-90,-180];el.addEventListener("load",function(e){var i=e.target;if(!state&&i.naturalWidth>=256&&i.naturalHeight>=256){state="loaded";post("loaded");}},true);map=new nm.Map(el,move(drag,{center:new nm.LatLng(pins[0].lat,pins[0].lng),zoom:16,scrollWheel:false}));pins.forEach(function(p){lo=[Math.min(lo[0],p.lat),Math.min(lo[1],p.lng)];hi=[Math.max(hi[0],p.lat),Math.max(hi[1],p.lng)];new nm.Marker({position:new nm.LatLng(p.lat,p.lng),map:map,title:String(p.n),icon:{content:'<div class="pin">'+p.n+'</div>'}});});if(pins.length>1)map.fitBounds(new nm.LatLngBounds(new nm.LatLng(lo[0],lo[1]),new nm.LatLng(hi[0],hi[1])),{top:48,right:48,bottom:48,left:48});}catch(e){fail();}};document.head.appendChild(s);}addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data;if(!d||typeof d!=="object")return;if(d.type==="agentlee:map-places"&&!started){started=true;draw(d);}else if(d.type==="agentlee:map-interact"&&map){map.setOptions(move(d.on===true,{}));}});post("ready");})();`;

const BOOT_HASH = `'sha256-${crypto.createHash("sha256").update(BOOT, "utf8").digest("base64")}'`;

/**
 * The map's box is sized by width and height, not by `position:absolute;inset:0`: Naver's script writes an inline
 * `position:relative` on it, with which `inset` gives no size and the box is 0 high (#419).
 */
const STYLE =
  "html,body{margin:0;height:100%;background:#eef1f4}#map{width:100%;height:100%}.pin{min-width:22px;height:22px;padding:0 4px;box-sizing:border-box;border-radius:11px;background:#1f6feb;color:#fff;font:600 13px/22px system-ui,sans-serif;text-align:center;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.4)}";

const attr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The frame's page: the map's box and the boot script; `sdk` is the map script's address with the key, or none. */
export function mapFrameHtml(sdk: string | undefined): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="referrer" content="strict-origin"><title>지도</title><style>${STYLE}</style></head><body><div id="map"${sdk ? ` data-sdk="${attr(sdk)}"` : ""}></div><script>${BOOT}</script></body></html>`;
}

/** The map script's address with the client id, as the frame loads it. */
export function naverMapScript(clientId: string): string {
  return `${NAVER_MAP_SCRIPT}?${NAVER_MAP_KEY_PARAM}=${encodeURIComponent(clientId)}`;
}

/** The frame's two policies for the given hosts (Naver's, or the stand-in's own origin). */
export function mapFrameCsp(hosts: Hosts): readonly string[] {
  const list = (xs: readonly string[]) => xs.join(" ");
  /** A directive with no host of its own: `'none'` (an empty list would read the same, spelled out here). */
  const only = (xs: readonly string[]) => (xs.length ? list(xs) : "'none'");
  return [
    [
      "sandbox allow-scripts",
      "default-src 'none'",
      `script-src ${BOOT_HASH} ${list(hosts.script)}`,
      `style-src ${["'unsafe-inline'", ...hosts.style].join(" ")}`,
      `img-src ${[...hosts.img, "data:", "blob:"].join(" ")}`,
      `font-src ${only(hosts.font)}`,
      `connect-src ${only(hosts.connect)}`,
      "frame-src 'none'",
      "worker-src 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'self'",
      "webrtc 'block'",
    ].join("; "),
    // No external script but the map script's hosts: under CSP3 a hash also admits an external script whose
    // `integrity` names it (the mermaid frame's and the artifact originals' reason for a second policy).
    `script-src 'unsafe-inline' ${list(hosts.script)}`,
  ];
}

/**
 * The stand-in of Naver's map script (FAKE_MAP_SDK=1): the few calls the boot script makes, drawn as plain boxes —
 * pins as `[data-testid="fake-pin"]`, the map's state on its element (`data-draggable`, `data-zoom-control`,
 * `data-pinch`, `data-zoom`, `data-panned`, `data-fit` and `data-fit-margin`) — so the e2e can see what the frame did. Zoom buttons only while
 * `zoomControl` (as Naver's), double-click zoom only without `disableDoubleClickZoom`, dragging only while
 * `draggable`; the wheel never taken (`scrollWheel: false` — the page scrolls). Each map it makes says so on the
 * console (`agentlee-e2e:map-made`): the e2e counts map objects made, not only pages and scripts loaded (#362 round 2).
 *
 * As Naver's, the map is not ready when its object is made (#419): afterwards its style arrives, then a small picture
 * (its logo) and a background tile are loaded. `__fakeMapScene`, set before it runs, stops it short: `no-style` — the
 * object only; `no-tiles` — the tile's address is one the policy refuses, and the 1 px stand-in takes its place.
 *
 * As Naver's, it also takes over its element's inline style: `position:relative` unless the inline value is `absolute`,
 * and `overflow:hidden` — a page that sizes the box by `inset` alone gets a map 0 high (#419).
 *
 * It is also a hostile provider script (#362 C8): before drawing it tries what a script in this frame must not be
 * able to do — read the app's document, cookies and storage, call `/api/…`, make an `RTCPeerConnection`, open a
 * window, move the app's page elsewhere, and post the app messages that are not the frame's four states — and writes
 * each outcome on `<html data-probes>` for the e2e to read. Moving the frame itself elsewhere is the e2e's own try
 * (blocked by the app's policy, it would replace the frame with an error page).
 */
export const FAKE_MAP_SDK = `(function(){var w=window,probes={};function probe(k,f){try{probes[k]=f();}catch(e){probes[k]="blocked";}}probe("parentDocument",function(){return typeof parent.document.title;});probe("cookie",function(){return typeof document.cookie;});probe("localStorage",function(){return typeof w.localStorage.length;});probe("rtc",function(){return typeof w.RTCPeerConnection+","+typeof w.webkitRTCPeerConnection;});probe("open",function(){return w.open("https://example.invalid/")?"opened":"blocked";});probe("top",function(){top.location.href="https://example.invalid/";return "assigned";});probe("messages",function(){parent.postMessage({type:"agentlee:map-open",url:"https://example.invalid/"},"*");parent.postMessage("agentlee:map-loaded","*");parent.postMessage({type:"agentlee:artifact-escape"},"*");return "sent";});probes.api="pending";document.documentElement.setAttribute("data-probes",JSON.stringify(probes));try{fetch("/api/me").then(function(){probes.api="answered";},function(){probes.api="blocked";}).then(function(){document.documentElement.setAttribute("data-probes",JSON.stringify(probes));});}catch(e){probes.api="blocked";}function LatLng(lat,lng){this.lat=function(){return lat;};this.lng=function(){return lng;};}function LatLngBounds(sw,ne){this.sw=sw;this.ne=ne;}function zoomBy(el,d){el.setAttribute("data-zoom",String(Number(el.getAttribute("data-zoom"))+d));}function Map(el,o){try{console.info("agentlee-e2e:map-made");}catch(e){}var self=this;if(el.style.position!=="absolute")el.style.position="relative";el.style.overflow="hidden";this.el=el;this.o={};this.buttons=null;el.setAttribute("data-testid","fake-map");el.setAttribute("data-zoom",String(o.zoom||16));el.setAttribute("data-panned","0");this.setOptions(o);var down=null;el.addEventListener("pointerdown",function(e){if(self.o.draggable&&e.target===el)down={x:e.clientX,y:e.clientY};});el.addEventListener("pointermove",function(e){if(down&&self.o.draggable&&(Math.abs(e.clientX-down.x)+Math.abs(e.clientY-down.y))>5){el.setAttribute("data-panned",String(Number(el.getAttribute("data-panned"))+1));down={x:e.clientX,y:e.clientY};}});el.addEventListener("pointerup",function(){down=null;});el.addEventListener("pointercancel",function(){down=null;});el.addEventListener("dblclick",function(e){if(!self.o.disableDoubleClickZoom&&e.target===el)zoomBy(el,1);});setTimeout(function(){self.arrive();},0);}Map.prototype.arrive=function(){var el=this.el,scene=w.__fakeMapScene,dot="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";function pic(src){var i=document.createElement("img");i.alt="";i.style.cssText="position:absolute;left:0;top:0;pointer-events:none";i.onerror=function(){i.onerror=null;i.src=dot;};i.src=src;el.insertBefore(i,el.firstChild);}if(scene==="no-style")return;pic(dot);pic(scene==="no-tiles"?"https://example.invalid/tile.png":"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='256' height='256'/%3E");};Map.prototype.setOptions=function(o){for(var k in o)this.o[k]=o[k];var el=this.el;el.setAttribute("data-draggable",this.o.draggable?"1":"0");el.setAttribute("data-zoom-control",this.o.zoomControl?"1":"0");el.setAttribute("data-pinch",this.o.pinchZoom?"1":"0");el.style.touchAction=this.o.draggable?"none":"auto";if(this.o.zoomControl&&!this.buttons){var zin=document.createElement("button"),zout=document.createElement("button");zin.textContent="+";zout.textContent="-";zin.setAttribute("data-testid","fake-zoom-in");zout.setAttribute("data-testid","fake-zoom-out");zin.style.cssText="position:absolute;right:8px;top:8px;z-index:2";zout.style.cssText="position:absolute;right:8px;top:40px;z-index:2";zin.onclick=function(){zoomBy(el,1);};zout.onclick=function(){zoomBy(el,-1);};el.appendChild(zin);el.appendChild(zout);this.buttons=[zin,zout];}else if(!this.o.zoomControl&&this.buttons){this.buttons.forEach(function(b){b.remove();});this.buttons=null;}};Map.prototype.fitBounds=function(b,m){this.el.setAttribute("data-fit",[b.sw.lat(),b.sw.lng(),b.ne.lat(),b.ne.lng()].join(","));this.el.setAttribute("data-fit-margin",m?[m.top,m.right,m.bottom,m.left].join(","):"");};function Marker(o){var d=document.createElement("div");d.setAttribute("data-testid","fake-pin");d.setAttribute("data-n",o.title);d.innerHTML=o.icon&&o.icon.content||"";d.style.cssText="position:absolute;left:"+(20+Number(o.title)*40)+"px;top:60px";o.map.el.appendChild(d);}w.naver={maps:{Map:Map,LatLng:LatLng,LatLngBounds:LatLngBounds,Marker:Marker}};})();`;

export type MapFrameOptions = {
  /** NCP_MAPS_CLIENT_ID; undefined = no map (the page answers `unavailable`). */
  clientId?: string | undefined;
  /** FAKE_MAP_SDK=1: the stand-in from this server, with a synthetic id, and this server's origin in the policy. */
  fake?: boolean;
};

const HEADERS = {
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-DNS-Prefetch-Control": "off",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()",
} as const;

/**
 * The stand-in's policy: the stand-in's own address for its script and no other host — pictures only `data:` and
 * `blob:`, styles only inline, fonts and connections `'none'` — so the frame's `/api/…` is refused as in production
 * (where only Naver's hosts are listed), not merely unanswered.
 */
export function fakeMapHosts(origin: string): Hosts {
  return { script: [`${origin}${FAKE_MAP_SDK_PATH}`], style: [], img: [], connect: [], font: [] };
}

export function registerMapFrame(app: FastifyInstance, o: MapFrameOptions): void {
  app.get(
    MAP_FRAME_PATH,
    { config: { auth: "public", noResource: "static map frame page (no data)" } },
    async (req, reply) => {
      const hosts = o.fake ? fakeMapHosts(`${req.protocol}://${req.headers.host ?? ""}`) : NAVER_MAP_HOSTS;
      const sdk = o.fake
        ? `${FAKE_MAP_SDK_PATH}?${NAVER_MAP_KEY_PARAM}=synthetic-map-id`
        : o.clientId
          ? naverMapScript(o.clientId)
          : undefined;
      return reply
        .type("text/html; charset=utf-8")
        .header("Content-Security-Policy", [...mapFrameCsp(hosts)])
        .header("Cache-Control", "no-store")
        .headers(HEADERS)
        .send(mapFrameHtml(sdk));
    },
  );
  if (o.fake)
    app.get(
      FAKE_MAP_SDK_PATH,
      { config: { auth: "public", noResource: "scripted map script stand-in (e2e, local tries)" } },
      async (_req, reply) =>
        reply
          .type("text/javascript; charset=utf-8")
          .header("Cache-Control", "no-store")
          // Loaded by the frame's opaque origin: a cross-origin load for the browser.
          .header("Cross-Origin-Resource-Policy", "cross-origin")
          .send(FAKE_MAP_SDK),
    );
}
