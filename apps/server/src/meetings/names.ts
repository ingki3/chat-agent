import { meetingNameOf, meetingStamp, type MeetingLine, type SetName } from "@agentlee/shared";
import { KNOWN_PLACEHOLDER } from "../secrets/known.js";

/**
 * #660: the speakers' names the minutes run finds. What it offers is checked here against the transcript it read
 * (masked), and here alone is decided which stored names are shown. Speakers are counted from 0, as they are stored.
 */
export type OfferedName = { speaker: number; name: string | null; at: readonly string[] };
/** A stored name: `line` (`seq.index`) is the line a found one is written in; null: its owner wrote it. */
export type NameRow = { speaker: number; name: string; line: string | null };

type Speech = Extract<MeetingLine, { kind: "speech" }>;
const speechOf = (lines: readonly MeetingLine[]) => lines.filter((l): l is Speech => l.kind === "speech");
/** The lines that read as they were said — the only ones evidence may be (meetings/redact.ts: what a mask leaves). */
const asSaid = (speech: readonly Speech[]) =>
  new Set(
    speech.filter(
      (l, i) => !l.text.includes(KNOWN_PLACEHOLDER) && !speech[i - 1]?.text.endsWith(KNOWN_PLACEHOLDER),
    ),
  );
/** Two names alike: their spaces apart. */
const alike = (name: string) => name.normalize("NFC").replace(/\s+/g, "");

/**
 * The offered names that hold (C2, C3): a number of the transcript, every time given a line's own, the name letter for
 * letter in one of those lines and one of them said by that speaker — only lines `asSaid` count. Nothing is tidied to make
 * it fit. One name for two numbers, or two for one: none of them. `taken`: the numbers its owner wrote or cleared.
 */
export function checkNames(
  lines: readonly MeetingLine[],
  offered: readonly OfferedName[],
  taken: ReadonlySet<number>,
): { speaker: number; name: string; line: string }[] {
  const speech = speechOf(lines);
  const whole = asSaid(speech);
  const named = offered.flatMap((o) => (o.name === null ? [] : [{ ...o, name: o.name }]));
  const clash = (o: (typeof named)[number]) =>
    named.some((p) => (p.speaker === o.speaker) !== (alike(p.name) === alike(o.name)));
  const out = new Map<number, { speaker: number; name: string; line: string }>();
  for (const o of named) {
    if (out.has(o.speaker) || taken.has(o.speaker) || clash(o)) continue;
    if (meetingNameOf(o.name) !== o.name || [...o.name].length < 2) continue;
    const cited = speech.filter((l) => o.at.includes(meetingStamp(l.startMs)));
    if (!o.at.every((at) => cited.some((l) => meetingStamp(l.startMs) === at))) continue;
    const evidence = cited.filter((l) => whole.has(l));
    const said = evidence.find((l) => l.text.includes(o.name));
    if (said && evidence.some((l) => l.speaker === o.speaker))
      out.set(o.speaker, { speaker: o.speaker, name: o.name, line: said.id });
  }
  return [...out.values()];
}

/**
 * The names shown — the page's, the tool's and the note's are these (C3, C5). `rows` and `lines` as masked now: a
 * written name as it is; a found one only while it is a name still (looked at first: masked, it and its line would read
 * the same), its line still says it, and its owner gave no number the same one.
 */
export function namesShown(rows: readonly NameRow[], lines: readonly MeetingLine[]): SetName[] {
  const at = new Map(speechOf(lines).map((l) => [l.id, l]));
  const written = new Set(rows.filter((r) => r.line === null).map((r) => alike(r.name)));
  return rows.flatMap(({ speaker, name, line }): SetName[] => {
    if (line === null) return [{ speaker, name }];
    if (!name || meetingNameOf(name) !== name || written.has(alike(name))) return [];
    const said = at.get(line);
    return said?.text.split(KNOWN_PLACEHOLDER).some((t) => t.includes(name))
      ? [{ speaker, name, foundMs: said.startMs }]
      : [];
  });
}
