/**
 * The public link check's map-link inputs (#362 C11, round 4): each row pinned to what really reads it — a Markdown
 * version to the server's own renderer (`markdownHtml`, the public page of a Markdown version), an HTML version to a
 * browser's HTML parser (apps/server/test/public-links-location-browser.test.ts). `countMapLinks` must give the same
 * number for each (apps/server/test/public-links-location.test.ts).
 */
export const G = "https://www.google.com/maps";

/** A Google map: `www.google.com` and the path's first segment `maps` (`/maps`, `/maps/…`) — relative to the page. */
export const isGoogleMap = (href: string) => {
  const u = new URL(href, "https://artifact.invalid/");
  return u.host === "www.google.com" && (u.pathname === "/maps" || u.pathname.startsWith("/maps/"));
};

/** Markdown versions and how many links to a Google map the server's renderer makes of each. */
export const MARKDOWN_LINKS: readonly (readonly [string, number])[] = [
  // Round 3: where an address ends.
  [`**${G}**`, 1], // bold: the closing ** is not the address's
  [`*${G}*`, 1],
  [`_${G}_`, 1],
  [`~~${G}~~`, 1],
  [`**${G}**, 다음`, 1],
  [`|a|b|\n|-|-|\n|${G}|x|`, 1], // a table's cell ends at |
  [`| a | b |\n|---|---|\n| ${G} | x |`, 1],
  [`a | b\n--|--\n${G}|x`, 1], // a table without the outer pipes
  [`(${G})`, 1], // an unmatched closing parenthesis is the sentence's
  [`(see ${G}).`, 1],
  [`"${G}"`, 1],
  [`"${G})"`, 1],
  [`${G}.`, 1],
  [`${G}!`, 1],
  [`${G};`, 1],
  [`${G}&amp;`, 1],
  [`${G}]`, 1],
  [`${G}](x)`, 1],
  [`[지도](${G})`, 1],
  [`[지도](${G})뒤`, 1],
  [`[지도](${G} "제목")`, 1],
  [`[지도](<${G}>)`, 1],
  [`<${G}>`, 1],
  [`${G}<b>`, 1],
  [`${G}/place/x`, 1],
  [`${G})foo`, 0],
  [`${G}).foo`, 0],
  [`${G}]bar`, 0],
  [`${G}*foo`, 0],
  [`${G}_old`, 0],
  [`${G}|x`, 0], // outside a table, | is the address's
  [`|a|\n|-|\n|${G}\\|x|`, 0], // an escaped pipe too
  [`**${G}**를 보세요`, 0], // a letter right after: the renderer keeps it all
  [`(${G})를`, 0],
  [`${G}.다음`, 0],
  [`${G}&amp;x`, 0],
  [`${G}"x`, 0],
  [`${G}>`, 0],
  [`${G}()`, 0],
  [`[지도](${G}*x)`, 0],
  [`<${G}*>`, 0],
  // Round 4: a link's destination where Markdown lets it start, and the blocks a table really has.
  [`[지도]( ${G})보기`, 1], // white space before the destination
  [`[지도](\n${G})`, 1], // a line ending before it
  [`[지도]( ${G}*)`, 0],
  [`[지도]( <${G}>)`, 1],
  [`![지도](${G})`, 1], // a picture: a link on the server's page
  [`[지도][r]\n\n[r]: ${G}`, 1], // a reference
  [`[지도][r]\n\n[r]: ${G}*`, 0],
  [`[지도][r]\n\n[r]: <${G}> "제목"`, 1],
  [`|a|b|\n|-|-|\n|x|y|\n# ${G}|x`, 0], // a heading ends the table: its | is the address's
  [`|a|b|\n|-|-|\n|x|y|\n> ${G}|x`, 0], // so does a quote
  [`> |a|b|\n> |-|-|\n> |${G}|x|`, 1], // a table inside a quote
  [`- |a|b|\n  |-|-|\n  |${G}|x|`, 1], // inside a list item
  [`|a|b|\n|-|\n|${G}|x|`, 0], // a delimiter row of another width: no table
  [`|a|b|\n|-|-|\n|${G}|x|\n\n${G}|x`, 1], // after a blank line, no longer the table
  [`|a|b|\n|-|-|\n|x|y|\n${G}|x`, 1], // a line right after the rows is still one
  ["```\n" + `${G}\n` + "```", 0], // code: no link (its text: MARKDOWN_TEXT)
  // A bare address is one link to its end: another address in it is its path, not a link of its own.
  [`https://example.com/?u=${G}`, 0],
  [`${G}*${G}`, 0],
  [`(${G}) ${G}`, 2],
  // A `www.` address is a link too (GFM: `http://www.…`).
  ["www.google.com/maps", 1],
  ["(www.google.com/maps)", 1],
  ["www.google.com/maps/place/x.", 1],
  ["www.google.com/maps*foo", 0],
  ["xwww.google.com/maps", 0],
];

/** Markdown versions whose map address the page shows as text, not a link: counted where it ends at `/maps`. */
export const MARKDOWN_TEXT: readonly (readonly [string, number])[] = [
  [`\`${G}\``, 1], // a code span
  [`[${G}]`, 1], // brackets with no link after them
  [`\`${G}*foo\``, 0],
  ["```\n" + `${G}\n` + "```", 1], // a code block
  ["```\n" + `${G}|x\n` + "```", 0],
];

/** The attributes a page's addresses are in (an element's link or its loaded resource). */
export const URL_ATTRIBUTES = ["href", "src", "action", "formaction", "poster", "data", "cite", "xlink:href"];

/**
 * HTML versions and how many of their URL attributes a browser reads as a Google map — no map address in their text,
 * which is counted as text (`HTML_TEXT`).
 */
export const HTML_LINKS: readonly (readonly [string, number])[] = [
  // Round 3: an attribute's value is the whole address.
  [`<a href="${G})foo">지도</a>`, 0],
  [`<a href="${G}]bar">지도</a>`, 0],
  [`<a href="${G})">지도</a>`, 0],
  [`<a href="${G}*">지도</a>`, 0],
  [`<a href='${G}|x'>지도</a>`, 0],
  [`<a href = "${G}.json">지도</a>`, 0],
  [`<a href="${G}">지도</a>`, 1],
  [`<a href='${G}'>지도</a>`, 1],
  [`<a href = "${G}">지도</a>`, 1],
  [`<a href="${G}?q=1">지도</a>`, 1],
  [`<a href="${G}/place/x">지도</a>`, 1],
  [`<a href=${G}>지도</a>`, 1],
  [`<img src="//www.google.com/maps">`, 1],
  // Round 4: white space the address parser drops, an unquoted value to its end, character references.
  [`<a href=" ${G}">지도</a>`, 1],
  [`<a href="${G} ">지도</a>`, 1],
  [`<a href="\n\t${G}\n">지도</a>`, 1],
  [`<a href="${G} x">지도</a>`, 0], // white space inside: part of the address
  [`<a href=${G}*>지도</a>`, 0],
  [`<a href=${G})foo>지도</a>`, 0],
  [`<a href=${G}/>지도</a>`, 1],
  [`<A HREF="${G}">지도</A>`, 1],
  [`<a href="${G}&sol;place">지도</a>`, 1], // &sol; is "/"
  [`<a href="${G}&#41;">지도</a>`, 0], // &#41; is ")"
  [`<a href="&#104;ttps://www.google.com/maps">지도</a>`, 1],
  [`<a href="${G}?a=1&amp;b=2">지도</a>`, 1],
  [`<iframe src="${G}/embed?pb=x"></iframe>`, 1],
  [`<form action="${G}"></form>`, 1],
  [`<a title="${G}" href="https://example.com/">예시</a>`, 0], // a title is no address
  [`<a href="https://example.com/?u=${G}">예시</a>`, 0], // another site's address
  [`<svg><a xlink:href="${G}"><text>지도</text></a></svg>`, 1],
  [`<a href="${G}" href="https://example.com/">지도</a>`, 1], // the first of two: the parser keeps it
];

/** HTML versions whose map address is text on the page: counted where it ends at `/maps`, as in a Markdown text. */
export const HTML_TEXT: readonly (readonly [string, number])[] = [
  [`<p>${G}</p>`, 1],
  [`<p>${G}*foo</p>`, 0],
  [`<p>(${G})</p>`, 1],
  [`<p>${G}&#41;foo</p>`, 0],
  [`<a href="${G}">${G}</a>`, 1], // a link's own address as its text: one
  [`<a href="https://example.com/">${G}</a>`, 1], // a map address as another link's text
  [`<script>const u = "${G}";</script>`, 1], // the page's code: a string
  [`<!-- ${G} -->`, 1], // in the page's source
];

/**
 * Pieces of Markdown documents as people write them (links of every form, references, tables in and out of quotes and
 * lists, code, headings, breaks, HTML, emphasis), joined by spaces, line breaks and blank lines into documents for
 * comparing the check with the renderer (`markdownDocuments`).
 */
const MARKDOWN_PIECES = [
  `[지도](${G})`,
  `[지도]( ${G})`,
  `[지도](${G} "제목")`,
  `[지도](<${G}>)`,
  `[지도](${G}*)`,
  `![그림](${G})`,
  `<${G}>`,
  G,
  `${G}.`,
  `${G},`,
  `**${G}**`,
  `(${G})`,
  `"${G}"`,
  `${G}/place/x`,
  `${G}*foo`,
  "www.google.com/maps",
  "[x][r]",
  "[r]",
  `[r]: ${G}`,
  `[r]: <${G}>`,
  `\`${G}\``,
  `<a href="${G}">x</a>`,
  `<!-- ${G} -->`,
  "|a|b|",
  "|-|-|",
  `|${G}|x|`,
  `| ${G} | y |`,
  "> 인용",
  `> |${G}|x|`,
  "- 항목",
  "1. 항목",
  "# 제목",
  "---",
  "```\n" + `코드 ${G}\n` + "```",
  "~~~\n" + `${G}*x\n` + "~~~",
  "    코드",
  "글자",
  "또 다른 글",
  "<div>",
  "</div>",
  "**굵게**",
  "_기울임_",
  `[a [b](${G}) c](https://example.com)`,
];

/** `count` documents of the pieces above, the same ones for a seed (a small linear congruential generator). */
export function markdownDocuments(count: number, seed: number): string[] {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const out: string[] = [];
  for (let d = 0; d < count; d++) {
    let md = "";
    for (let k = 2 + Math.floor(next() * 10); k > 0; k--) {
      md += MARKDOWN_PIECES[Math.floor(next() * MARKDOWN_PIECES.length)];
      const gap = next();
      md += gap < 0.45 ? " " : gap < 0.85 ? "\n" : "\n\n";
    }
    out.push(md);
  }
  return out;
}
