import type { FakeStep } from "./fake.js";

/**
 * 회의록 모드 실시간 번역 (#287) on the scripted runtime (tests, FAKE_RUNTIME=1 — never a real model): a batch's turn
 * (`<meeting_translation>` + its JSON) is answered with every line "translated" as `[<target>] <its words>`, as the
 * one JSON object the translator reads, and a usage report. Its text is the batch's own masked words — nothing else.
 */
export function translationSteps(t: string): FakeStep[] | undefined {
  const m = /^<meeting_translation>\n([\s\S]*)\n<\/meeting_translation>$/.exec(t);
  if (!m) return undefined;
  let req: { target?: unknown; lines?: { id?: unknown; text?: unknown }[] };
  try {
    req = JSON.parse(m[1]!) as typeof req;
  } catch {
    return [{ text: "번역할 줄을 읽지 못했어요." }];
  }
  const target = typeof req.target === "string" ? req.target : "?";
  const translations = (req.lines ?? []).map((l) => ({
    id: String(l.id),
    text: `[${target}] ${typeof l.text === "string" ? l.text : ""}`,
  }));
  return [
    { text: JSON.stringify({ translations }) },
    { usage: { inputTokens: 40 + 10 * translations.length, outputTokens: 12 * translations.length } },
  ];
}
