/**
 * #438: what one `~` and two mean, for the chat screen, the server's pages and the link reader alike. Each: a name, the
 * markdown, the HTML that must be on the page (the same from both renderers), and how many struck-through texts it has.
 */
export const TILDE_CASES: readonly (readonly [name: string, md: string, html: string, struck: number])[] = [
  ["two ranges in a sentence", "평일 7~18시, 토 11~19시", "평일 7~18시, 토 11~19시", 0],
  ["two ranges of a count", "약 10~20개, 30~40명", "약 10~20개, 30~40명", 0],
  ["one range", "12~1시만 붐벼요", "12~1시만 붐벼요", 0],
  ["ranges with spaces", "7 ~ 18시, 11 ~ 19시", "7 ~ 18시, 11 ~ 19시", 0],
  ["two tildes strike through", "~~지움~~", "<del>지움</del>", 1],
  ["one tilde around a word does not", "가 ~글~ 나", "가 ~글~ 나", 0],
  ["one and two do not pair", "가 ~글~~ 나", "가 ~글~~ 나", 0],
  ["struck text beside ranges", "7~18시 ~~지움~~ 11~19시", "7~18시 <del>지움</del> 11~19시", 1],
  ["ranges in struck text", "가 ~~7~18시, 11~19시~~ 나", "가 <del>7~18시, 11~19시</del> 나", 1],
  ["ranges in bold", "**7~18시, 11~19시**", "<strong>7~18시, 11~19시</strong>", 0],
  ["ranges over two lines", "7~18시\n11~19시", "7~18시\n11~19시", 0],
  [
    "ranges in a table's cell",
    "| 요일 | 시간 |\n|---|---|\n| 평일 | 7~9시, 11~19시 |",
    "<td>7~9시, 11~19시</td>",
    0,
  ],
  ["ranges in a list's item", "- 7~18시, 11~19시\n- ~~지움~~", "<li>7~18시, 11~19시</li>", 1],
  ["a code fence of tildes", "~~~\n7~18시, ~~11~~\n~~~", "7~18시, ~~11~~\n</code></pre>", 0],
];
