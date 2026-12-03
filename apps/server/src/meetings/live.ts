import {
  defuseTag,
  frameExternal,
  meetingLines,
  meetingLineText,
  meetingStamp,
  type MeetingLine,
  type MeetingTranscript,
  type MeetingView,
} from "@agentlee/shared";
import { MEETING_TOOL_LIMITS } from "@agentlee/mcp-tools/meeting";
import { fold } from "../files/text.js";

/**
 * 회의록 모드's questions (#273 stage ③): what the model reads of a meeting — the `meeting_transcript` tool's answers
 * and the note at the end of every turn's input. Both are made only of what `MeetingService.transcript(id)` (the whole
 * transcript, masked at that read) and `view(id)` return (lock L1): no matcher of its own, nothing read from the rows.
 * The lines are `meetingLines` / `meetingLineText` (shared with the page, lock L2).
 */

/** The note's size at most (UTF-16 units, its tags included): what the context reserves for it (review R2). */
export const MEETING_NOTE_MAX = 1700;
/** The recent lines in the note: at most this many, this many units together. */
const NOTE_LINES = 20;
const NOTE_LINE_UNITS = 1500;
/** Pieces without words named in a status (more: only how many). */
const UNTRANSCRIBED_NAMED = 20;
export const MEETING_NOTE_TAG = "meeting_status";
/** Said instead of the note when a permitted read failed (never blocks the run). */
export const MEETING_NOTE_FAILED = `<${MEETING_NOTE_TAG}>\n회의 상태를 읽지 못함\n</${MEETING_NOTE_TAG}>`;

const STATE_TEXT: Record<MeetingView["status"], string> = {
  recording: "녹음 중",
  finishing: "마무리 중",
  ended: "녹음 끝",
  finalizing: "정리 중",
  done: "완료",
  stopped: "멈춤",
  failed: "실패",
};

/** `m분 s초`. */
const minSec = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}분 ${s % 60}초` : `${s % 60}초`;
};

/** Pieces with no words (missing, failed, or whose last stretch failed), in order: their numbers or only a count. */
function untranscribed(lines: readonly MeetingLine[]): { seqs: number[]; count: number } {
  const seqs = [...new Set(lines.filter((l) => l.kind !== "speech").map((l) => l.seq))];
  return { seqs: seqs.length > UNTRANSCRIBED_NAMED ? [] : seqs, count: seqs.length };
}

/** The tool's `status` (review R8): how far, what is left, which pieces have no words, why it stopped. */
export function meetingStatus(view: MeetingView, lines: readonly MeetingLine[]) {
  const gaps = untranscribed(lines);
  return {
    state: view.status,
    transcribedUntil: meetingStamp(view.transcribedUntilMs),
    recordedSeconds: view.recordedSeconds,
    pending: view.pieces.pending,
    waiting: view.pieces.waiting ?? 0,
    missing: view.pieces.missing,
    failed: view.pieces.failed,
    untranscribedPieces: gaps.count,
    ...(gaps.seqs.length ? { untranscribedSeqs: gaps.seqs } : {}),
    speakers: "provisional" as const,
    ...(view.errorCode ? { stopReason: view.errorCode } : {}),
  };
}

/** One line for the model: cut to `lineUnits` with "…" (never inside a surrogate pair). */
function rendered(l: MeetingLine): string {
  const t = meetingLineText(l);
  if (t.length <= MEETING_TOOL_LIMITS.lineUnits) return t;
  let end = MEETING_TOOL_LIMITS.lineUnits - 1;
  if (/[\uD800-\uDBFF]/.test(t[end - 1]!)) end--;
  return `${t.slice(0, end)}…`;
}

/** Spaces gone, letter case folded (`fold`: one unit to one) — a query word and a line compared alike. */
const norm = (s: string) => fold(s).replace(/\s+/g, "");

export type MeetingToolInput = {
  query?: string | undefined;
  fromSec?: number | undefined;
  toSec?: number | undefined;
  cursor?: string | undefined;
  maxResults?: number | undefined;
};
export type MeetingToolAnswer =
  { ok: true; output: Record<string, unknown>; count: number } | { ok: false; code: "meeting_bad_input" };

const BAD = { ok: false, code: "meeting_bad_input" } as const;

/**
 * The tool's answer from one read (`transcript` whole, `view`): a search (`query`) or a read in order (review R7).
 * Search: `total`/`maxResults` count matching segments; one segment before and after each (shared ones once);
 * `next.cursor` is the first match not given. Read: `next.cursor` is the first line not given. A page holds at most
 * `pageUnits` of rendered lines (at least one match or line). Lines without a time are in a read without a range only.
 */
export function answerMeetingTool(
  view: MeetingView,
  transcript: MeetingTranscript,
  input: MeetingToolInput,
): MeetingToolAnswer {
  const from = input.fromSec ?? 0;
  const to = input.toSec;
  if (to !== undefined && to <= from) return BAD;
  const ranged = input.fromSec !== undefined || input.toSec !== undefined;
  const all = meetingLines(transcript);
  const inRange = (l: MeetingLine) =>
    l.kind === "speech" && l.startMs >= from * 1000 && (to === undefined || l.startMs < to * 1000);
  const status = meetingStatus(view, all);
  const page = (body: string[], none = "(받아쓴 내용 없음)") =>
    frameExternal({ source: "meeting_transcript", content: body.join("\n") || none });

  if (input.query !== undefined) {
    const words = input.query.split(/\s+/).filter(Boolean);
    if (!words.length || words.length > MEETING_TOOL_LIMITS.queryWords) return BAD;
    const want = words.map(norm);
    const speech = all.filter((l) => l.kind === "speech");
    const hits = speech
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => inRange(l) && want.every((w) => norm((l as { text: string }).text).includes(w)));
    let start = 0;
    if (input.cursor !== undefined) {
      start = hits.findIndex((h) => h.l.id === input.cursor);
      if (start < 0) return BAD;
    }
    const max = input.maxResults ?? MEETING_TOOL_LIMITS.defaultResults;
    // What a hit adds: its segment and one each side, those already given left out (a "…" before a jump).
    const shown = new Set<number>();
    let last = -2;
    const linesOf = (i: number): { add: string[]; lastHere: number } => {
      const add: string[] = [];
      let lastHere = last;
      for (const j of [i - 1, i, i + 1]) {
        if (j < 0 || j >= speech.length || shown.has(j)) continue;
        if (lastHere >= 0 && j !== lastHere + 1) add.push("…");
        add.push(rendered(speech[j]!));
        lastHere = j;
      }
      return { add, lastHere };
    };
    const give = (i: number, lastHere: number) => {
      for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < speech.length) shown.add(j);
      last = lastHere;
    };
    // The hits before the cursor were given on earlier pages (it names the first one not given): what they gave is
    // not given again, so pages joined are the one answer's lines (review r1 P2).
    for (let k = 0; k < start; k++) give(hits[k]!.i, linesOf(hits[k]!.i).lastHere);
    const body: string[] = [];
    let units = 0;
    let given = 0;
    let k = start;
    for (; k < hits.length && given < max; k++) {
      const { i } = hits[k]!;
      const { add, lastHere } = linesOf(i);
      const size = add.reduce((n, s) => n + s.length + 1, 0);
      if (given > 0 && units + size > MEETING_TOOL_LIMITS.pageUnits) break;
      give(i, lastHere);
      body.push(...add);
      units += size;
      given++;
    }
    return {
      ok: true,
      count: given,
      output: {
        status,
        total: hits.length,
        ...(k < hits.length ? { next: { cursor: hits[k]!.l.id } } : {}),
        content: page(body, given ? "(이 적중 구간은 앞 결과에 이미 나왔어요)" : "(찾은 구간 없음)"),
      },
    };
  }

  const lines = ranged ? all.filter(inRange) : all;
  let start = 0;
  if (input.cursor !== undefined) {
    start = lines.findIndex((l) => l.id === input.cursor);
    if (start < 0) return BAD;
  }
  const body: string[] = [];
  let units = 0;
  let k = start;
  for (; k < lines.length; k++) {
    const t = rendered(lines[k]!);
    if (body.length && units + t.length + 1 > MEETING_TOOL_LIMITS.pageUnits) break;
    body.push(t);
    units += t.length + 1;
  }
  return {
    ok: true,
    count: body.length,
    output: {
      status,
      total: lines.length,
      ...(k < lines.length ? { next: { cursor: lines[k]!.id } } : {}),
      content: page(body),
    },
  };
}

/**
 * The note's status line (review R8, r1 P3): state, how far (`mm:ss` as the lines, and in words), what is left, the
 * missing and the failed pieces apart, the pieces without words, why it stopped.
 */
function statusLine(view: MeetingView, lines: readonly MeetingLine[]): string {
  const gaps = untranscribed(lines);
  return [
    `회의 상태: ${STATE_TEXT[view.status]}`,
    `${meetingStamp(view.transcribedUntilMs)}(${minSec(view.transcribedUntilMs)})까지 받아씀`,
    `처리 대기 ${view.pieces.pending}개`,
    `아직 안 온 조각 ${view.pieces.waiting ?? 0}개`,
    ...(view.pieces.missing ? [`도착하지 않은 조각 ${view.pieces.missing}개`] : []),
    ...(view.pieces.failed ? [`받아쓰기 실패 조각 ${view.pieces.failed}개`] : []),
    ...(gaps.count
      ? [
          gaps.seqs.length
            ? `받아쓰기 없는 조각 ${gaps.seqs.join(", ")}번`
            : `받아쓰기 없는 조각 ${gaps.count}개`,
        ]
      : []),
    ...(view.errorCode ? [`중단 이유 ${view.errorCode}`] : []),
    "화자 번호는 임시",
  ].join(" · ");
}

/** The end of `t` in `keep` units, after "…" (never starting inside a surrogate pair). */
function keepEnd(t: string, keep: number): string {
  if (t.length <= keep) return t;
  let cut = t.length - Math.max(0, keep - 1);
  if (/[\uDC00-\uDFFF]/.test(t[cut] ?? "")) cut++;
  return `…${t.slice(cut)}`;
}

/**
 * The note at the end of a meeting turn's input (review R2): the state and the newest lines (at most 20 and 1,500
 * units: the oldest go first, a last line too long alone keeps its end after "…"), framed as outside content, the
 * note's own tag defused inside. At most `MEETING_NOTE_MAX` units: past it (a long status, defused tags), older lines
 * go, then the last one is shortened.
 */
export function meetingNote(view: MeetingView, transcript: MeetingTranscript): string {
  const lines = meetingLines(transcript);
  const recent: string[] = [];
  let units = 0;
  for (const l of [...lines].reverse().slice(0, NOTE_LINES)) {
    const t = meetingLineText(l);
    const add = t.length + (recent.length ? 1 : 0);
    if (units + add > NOTE_LINE_UNITS) {
      if (!recent.length) recent.unshift(keepEnd(t, NOTE_LINE_UNITS));
      break;
    }
    recent.unshift(t);
    units += add;
  }
  const head = statusLine(view, lines);
  const assemble = (r: readonly string[]) => {
    const body = r.length
      ? `최근 받아쓴 구간:\n${frameExternal({ source: "meeting", content: r.join("\n") })}`
      : "최근 받아쓴 구간: 없음";
    return `<${MEETING_NOTE_TAG}>\n${defuseTag(`${head}\n${body}`, MEETING_NOTE_TAG)}\n</${MEETING_NOTE_TAG}>`;
  };
  let note = assemble(recent);
  while (note.length > MEETING_NOTE_MAX && recent.length > 1) note = assemble((recent.shift(), recent));
  for (let i = 0; i < 4 && note.length > MEETING_NOTE_MAX && recent.length === 1; i++) {
    recent[0] = keepEnd(recent[0]!, recent[0]!.length - (note.length - MEETING_NOTE_MAX) - 4);
    note = assemble(recent);
  }
  if (note.length > MEETING_NOTE_MAX) note = assemble([]);
  return note.length <= MEETING_NOTE_MAX ? note : MEETING_NOTE_FAILED;
}
