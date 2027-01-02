import { MOTION_LIMITS } from "@agentlee/shared";

/**
 * A moving picture (#758): an HTML version whose first line is the mark below — the one place its length is written.
 * Its page gives `window.motion = (t) => {…}`, which draws the picture at second `t`. Nothing of it is run to tell.
 */
const HEAD = /^(\s*<!doctype html>\s*)<meta name="motion" content="([1-9][0-9]?)">/i;
/** A mark begins in a page's first characters, this many; past them it is only text. */
export const MOTION_WITHIN = 1000;
/** As much of a page as says whether it is one (lists read no more of it). */
export const MOTION_HEAD = MOTION_WITHIN + 40;

/** Its length in whole seconds, or undefined: any other HTML. By its text, so a restored or copied one is one too. */
export function motionSeconds(content: string): number | undefined {
  const [, before = "", seconds] = HEAD.exec(content.slice(0, MOTION_HEAD)) ?? [];
  const n = before.length < MOTION_WITHIN ? Number(seconds) : 0;
  return n >= MOTION_LIMITS.minSeconds && n <= MOTION_LIMITS.maxSeconds ? n : undefined;
}

/** The line that starts its drawing. */
export const MOTION_DRAW = /^[ \t]*window\.motion = \(t\) => \{/gm;

/** The picture keeps clear of the bar: a page as tall as its frame ends where the bar begins. */
const BAR =
  "body{height:calc(100% - 44px)}" +
  "#motion-bar{position:fixed;inset:auto 0 0;height:44px;display:flex;align-items:center;gap:10px;padding:0 12px;box-sizing:border-box;font:13px system-ui,sans-serif;color:#fff;background:#111c;z-index:2147483647}" +
  "#motion-bar button{font:inherit;min-width:56px;height:32px;border:1px solid #fff6;border-radius:8px;background:none;color:inherit;cursor:pointer}#motion-bar input{flex:1;min-width:0}";

/** Put after the page as it is served — never stored: play, pause, the place, the time. At rest: the last picture. */
export function motionPlayer(seconds: number): string {
  return `<style>${BAR}</style><div id="motion-bar"><button type="button">재생</button><input type="range" min="0" max="${seconds}" step="0.01" value="${seconds}" aria-label="위치"><output></output></div><script>(function(){
var S=${seconds},d=document.getElementById("motion-bar"),b=d.children[0],r=d.children[1],o=d.children[2],t=S,from=0,on=false;
function draw(){try{window.motion(t)}catch(e){on=false;b.disabled=true;o.textContent="재생할 수 없어요";return}
r.value=t;o.textContent=Math.floor(t)+" / "+S+"초";b.textContent=on?"멈춤":"재생"}
function step(now){if(!on)return;t=Math.max(0,Math.min(S,(now-from)/1000));if(t>=S)on=false;draw();if(on)requestAnimationFrame(step)}
function play(){if(t>=S)t=0;on=true;from=performance.now()-t*1000;requestAnimationFrame(step)}
b.onclick=function(){if(on){on=false;draw()}else play()};
r.oninput=function(){on=false;t=Number(r.value);draw()};
draw();if(!b.disabled&&!matchMedia("(prefers-reduced-motion: reduce)").matches)play()})()</script>`;
}

/** For a picture, a PDF or the frames of an MP4: the last picture, no bar. */
export const motionStill = (seconds: number) => `<script>try{window.motion(${seconds})}catch(e){}</script>`;
