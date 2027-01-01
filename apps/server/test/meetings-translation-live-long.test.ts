import crypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { closers } from "./helpers/meeting-app.js";
import { rows as storedRows } from "./helpers/translation-app.js";
import { bodyOf, setup } from "./helpers/live-translation.js";

/**
 * #300 (PR #302 r18): an adoption on a long meeting — its own file, so the registry is only this test's (a file with
 * many apps started before it registers hundreds of synthetic values, and storing 1,320 translations then takes long).
 */

vi.mock("../../web/src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

it("r18 P2: a long meeting (1,320 translated lines), an adopted result with 1 or 6 sentence ends: its spans judged on one read of the page — quick", async () => {
  const t = await setup();
  const m = await t.make({ targetLang: "en" });
  const id = m.conversation.id;
  const n = 220;
  const put = t.db.$client.prepare(
    "INSERT INTO meeting_pieces(id,meeting_id,seq,status,segments,updated_at) VALUES(?,?,?,'done',?,?)",
  );
  for (let seq = 1; seq <= n; seq++)
    put.run(
      crypto.randomUUID(),
      id,
      seq,
      JSON.stringify(
        Array.from({ length: 6 }, (_, k) => ({
          start: (seq - 1) * 30_000 + k * 5000,
          end: (seq - 1) * 30_000 + k * 5000 + 4900,
          text: "오늘 회의에서 진행 상황과 다음 주 일정을 검토했습니다.",
          speaker: k % 2,
        })),
      ),
      t.clock.t,
    );
  t.svc.wake();
  await t.svc.translationIdle();
  expect(storedRows(t, id)).toHaveLength(n * 6);
  await t.speak(m, n + 1, 0, 3);
  t.live.st.next = () => ["준비"];
  await t.tick();
  await t.tick();
  const svc = t.svc as unknown as { readTranscript(...a: unknown[]): unknown };
  const tr = (t.svc as unknown as { translator: { liveAdopted(id: string): void } }).translator;
  const read = svc.readTranscript.bind(svc);
  let reads = 0;
  vi.spyOn(svc, "readTranscript").mockImplementation((...a: unknown[]) => {
    if ((a[2] as { check?: unknown } | undefined)?.check) reads++;
    return read(...a);
  });
  const adopt = tr.liveAdopted.bind(tr);
  const samples: { ms: number; reads: number }[] = [];
  vi.spyOn(tr, "liveAdopted").mockImplementation((x: string) => {
    reads = 0;
    const t0 = performance.now();
    adopt(x);
    samples.push({ ms: performance.now() - t0, reads });
  });
  let at = 3;
  for (const count of [1, 6, 1, 6, 1, 6]) {
    const sentence = samples.length % 2 === 0 ? "자료를 확인합니다." : "진행을 검토합니다.";
    at = await t.adopt(m, n + 1, at, [`${sentence}${" 다음입니다.".repeat(count - 1)} 오늘은`]);
  }
  // One read of the page per adoption, whatever its sentence ends (before: one per end — 6).
  expect(samples.map((x) => x.reads)).toEqual([1, 1, 1, 1, 1, 1]);
  // Two results agreeing on the same six sentences: each span judged once on that read (PR #302 r19 — this result's
  // own spans and those to send are the same ones).
  const svc2 = t.svc as unknown as { fastChecks(id: string, ps: (readonly [number, number])[]): string[] };
  const many = svc2.fastChecks.bind(svc2);
  const asked: string[][] = [];
  vi.spyOn(svc2, "fastChecks").mockImplementation((x, ps) => {
    asked.push(ps.map(([a, b]) => `${a}:${b}`));
    return many(x, ps);
  });
  const agreed = `자료를 확인합니다.${" 다음입니다.".repeat(5)} 오늘은`;
  const firsts: number[] = [];
  const agreements: number[] = [];
  // Two rounds: a third would be past the piece's 30 s, its sound not taken — nothing adopted.
  for (let r = 0; r < 2; r++) {
    // Another source first (no pair with the one before), then the same six sentences twice: they agree.
    at = await t.adopt(m, n + 1, at, [`다른 문장입니다 ${r}`]);
    at = await t.adopt(m, n + 1, at, [agreed]);
    expect(samples).toHaveLength(6 + 3 * r + 2);
    firsts.push(samples.at(-1)!.ms);
    at = await t.adopt(m, n + 1, at, [agreed]);
    expect(samples).toHaveLength(6 + 3 * r + 3);
    // They agreed: the six sentences sent (the spans to send were asked about too — the same six).
    expect(bodyOf(t.translations().at(-1)!.input).lines[0]!.text).toBe(agreed.replace(/ 오늘은$/, ""));
    const last = asked.at(-1)!;
    expect(last).toHaveLength(6);
    expect(new Set(last).size).toBe(6);
    expect(samples.at(-1)!.reads).toBe(1);
    agreements.push(samples.at(-1)!.ms);
  }
  // To agree takes about as long as to adopt the same six sentences the first time, in this same run (1.0 measured;
  // the quicker of the two rounds each — a slow moment only adds). A limit in ms failed on a slow machine (#698).
  expect(Math.min(...agreements)).toBeLessThanOrEqual(3 * Math.min(...firsts));
});
