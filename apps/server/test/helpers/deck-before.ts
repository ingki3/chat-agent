import { MARKDOWN_STYLE, markdownHtml } from "../../src/artifacts/markdown.js";
import { page } from "../../src/artifacts/serve.js";
import { VISUAL_STYLE } from "../../src/artifacts/visual.js";

/**
 * A deck as it was made before it had styles (#591 C2), to hold the basic style against: the CSS and the HTML of dev
 * `51a8d15b`, written out here — nothing is taken from the page it is held against. (Its buttons show without the
 * script.) The basic DESIGN.md is made to look like it: change its look and this goes too.
 */
const DECK_STYLE =
  "html,body{height:100%}body{padding:0;display:flex;flex-direction:column}" +
  "main{flex:1;min-height:0;display:flex;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;scrollbar-width:none;outline:0}" +
  "section.md{flex:0 0 100%;box-sizing:border-box;max-width:none;margin:0;overflow-y:auto;scroll-snap-align:start;scroll-snap-stop:always;display:flex;font-size:clamp(17px,min(2.2vw,3.9vh),40px);line-height:1.5}" +
  ".in{width:100%;max-width:44em;margin:0 auto;padding:1.4em 1.4em .6em;box-sizing:border-box}section:first-child .in{margin:auto}" +
  ".md h1{font-size:1.9em;line-height:1.25}.md h2{font-size:1.45em;line-height:1.3;margin:0 0 .6em}.md h3{font-size:1.1em}.md li{margin:.25em 0}" +
  ".md code{font-size:.85em}.md :is(th,td)[align=right]{text-align:right}" +
  ".vz-w{display:none}.vz-n{display:block}.vz svg{--c:60vh;width:100%;max-height:var(--c)}@media print{.vz svg{max-height:4.6in}}" +
  "@media screen{:is([data-chart=hbar],[data-chart=waterfall]) svg{max-height:max(var(--c),min(var(--h),1800px))}}" +
  "@media screen and (min-width:1100px) and (min-height:620px){.vz-stats,.vz-steps,.vz-compare,.vz-timeline,.callout{zoom:1.4}}" +
  "nav{display:flex;align-items:center;justify-content:center;gap:16px;padding:6px;font-size:14px}nav[hidden]{display:none}" +
  "nav button{font:inherit;font-size:20px;min-width:56px;height:40px;border:1px solid #8886;border-radius:10px;background:none;color:inherit;cursor:pointer}nav button:disabled{opacity:.35}" +
  "@media screen and (max-height:160px){html,body{height:auto}main{display:block;overflow:visible}section.md{min-height:450px;border-bottom:1px solid #8886;font-size:20px}.vz svg{--c:300px}nav{display:none}}" +
  "@page{size:13.333in 7.5in;margin:0}" +
  "@media print{html,body{height:auto;display:block}main{display:block;overflow:visible}nav{display:none}" +
  "section.md{display:block;overflow:visible;font-size:26px;break-after:page;position:relative}section.md:last-child{break-after:auto}" +
  ".in{max-width:none;padding:.5in .7in;box-decoration-break:clone;-webkit-box-decoration-break:clone}.md :is(tr,li,h2){break-inside:avoid}.md h2{break-after:avoid}}";
/** What #661 changed since: the links, the good and the careful, an important box's title and a quote that read. */
const READS =
  ".md a{color:#2f5d8a}.md{--vc-ok:#2b774b;--vc-warn:#9d5519}.callout-important>.callout-title{color:inherit}.md blockquote{opacity:1}" +
  "@media screen and (prefers-color-scheme:dark){.md a{color:#7fb0e0}.md{--vc-ok:#6cc08f;--vc-warn:#e3a066}}";
const slideBefore = (markdown: string) =>
  markdownHtml(markdown)
    .replaceAll('<a href="', '<a target="_blank" rel="noreferrer" href="')
    .replace(/viewBox="0 0 360 (\d+)"/g, '$& style="--h:$1px"')
    .replace(/ xmlns="http:\/\/www\.w3\.org\/[^"]*"/g, "");
export function deckBefore(slides: readonly string[]): string {
  const sections = slides.map(
    (s, i) =>
      `<section class="md" aria-label="${i + 1} / ${slides.length}"><div class="in">${slideBefore(s)}</div></section>`,
  );
  return page(
    "발표",
    `<style>${MARKDOWN_STYLE}${VISUAL_STYLE}${DECK_STYLE}${READS}</style><main tabindex="0">${sections.join("")}</main><nav aria-label="장 넘기기"><button type="button" aria-label="이전 장">‹</button><output>1 / ${slides.length}</output><button type="button" aria-label="다음 장">›</button></nav>`,
  );
}

const F = "```";
const b = (l: string, o: unknown) => `${F}${l}\n${JSON.stringify(o)}\n${F}`;
const L = ["1월", "2월", "3월", "4월", "5월", "6월"],
  two = [
    { name: "밤", values: [40, 46, 58, 71, 88, 96] },
    { name: "낮", values: [140, 126, 118, 121, 98, 90] },
  ];
/** Slides of every kind of content a deck can hold; all of it made up. */
export const DECK_SLIDES = [
  "# 발표 제목 한 줄\n\n한 줄 설명과 [주소](https://example.com/)",
  "## 요점 한 문장이다\n\n- 첫 항목 **굵게** 그리고 *기울임*\n- 둘째 항목 `코드`\n  - 안쪽 항목\n- [주소](https://example.com/)가 든 항목\n\n1. 하나\n2. 둘",
  "## 작은 표\n\n| 안 | 하루 | 판정 |\n|---|---:|:---:|\n| 매일 열기 | 96 | △ 조건부 |\n| 금·토만 `코드` | 67 | ✓ 가능 |\n| 무인 | 80 | ✕ 불가 |\n\n### 작은 제목\n\n표 아래의 글이다. 두 줄이 될 만큼 길게 적은 문장으로 줄 간격이 같은지 본다. 휴대폰에서는 여러 줄이 된다.",
  "## 인용과 코드\n\n> 인용한 글 한 줄\n\n```js\nconst a = 1;\n```\n\n---\n\n글과 식 $a^2+b^2$ 그리고\n\n$$\\int_0^1 x dx$$\n\n![그림](https://example.com/a.png)",
  `## 꺾은선\n\n${b("chart", { type: "line", labels: L, series: two, unit: "명" })}`,
  `## 막대\n\n${b("chart", { type: "bar", labels: L, series: two.slice(0, 1), unit: "명" })}`,
  `## 가로 막대\n\n${b("chart", { type: "hbar", labels: L, series: two, unit: "명" })}`,
  `## 원\n\n${b("chart", { type: "pie", labels: L.slice(0, 4), series: [{ name: "밤", values: [40, 30, 20, 10] }], unit: "%" })}`,
  `## 숫자 카드\n\n${b("stats", {
    items: [
      { label: "하루", value: 96, unit: "명", delta: "+16", trend: "up", tone: "good", note: "덧붙임" },
      { label: "민원", value: 5, unit: "건", delta: "+2", trend: "up", tone: "bad" },
      { label: "근무", value: 2, unit: "명" },
    ],
  })}`,
  `## 단계\n\n${b("steps", {
    title: "차례",
    steps: [
      { title: "인력 정하기", detail: "밤 근무 2명" },
      { title: "8주 시험", detail: "금·토만" },
      { title: "판단", detail: "하루 80명" },
    ],
  })}`,
  `## 비교\n\n${b("compare", {
    columns: [
      { title: "가", summary: "설명", pros: ["좋음"], cons: ["나쁨"] },
      { title: "나", points: ["보통", "점"] },
    ],
  })}`,
  `## 연혁\n\n${b("timeline", {
    events: [
      { date: "2026-01", title: "시작", detail: "설명" },
      { date: "2026-06", title: "끝" },
    ],
  })}`,
  "## 상자\n\n> [!NOTE]\n> 알림 글\n\n> [!TIP]\n> 도움 글\n\n> [!WARNING]\n> 주의 글\n\n> [!CAUTION]\n> 경고 글\n\n> [!IMPORTANT]\n> 중요 글",
  `## 실패한 블록\n\n${F}chart\n{"type":"line"}\n${F}`,
  `## 폭포\n\n${b("chart", { type: "waterfall", labels: ["입장료", "인건비", "전기"], series: [{ name: "늘고 줄어든 값", values: [120, -45, -12.5] }], totalLabel: "남은 돈", unit: "만 원" })}`,
  "# 첫 단계\n\n## 둘째 단계\n\n### 셋째 단계\n\n#### 넷째 단계\n\n##### 다섯째 단계\n\n###### 여섯째 단계\n\n> ### 인용 안 셋째\n>\n> ##### 인용 안 다섯째\n\n- ###### 항목 안 여섯째",
  "제목 없는 장의 글\n\n- 항목",
  "## 출처\n\n- 보고서, 2026-01-01, https://example.com/x",
];
