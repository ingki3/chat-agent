import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CSRF_HEADER,
  Message,
  SharedView,
  parseVisualBlock,
  type CreatePublicLinkResponse,
  type MessagePart,
  type PublicLinkCheck,
  type Run,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * Visual blocks under the run manager (#412 C3, C8, C9 — the convention of #367): the block is text of the answer, so a
 * share, a fork and a build from before have it as written; a registered value in it is masked, and no public link
 * shows one. How it is drawn: packages/shared/test/visual*.test.ts, artifact-visual.test.ts, e2e/visual.spec.ts.
 * The diagrams (#608) are such blocks too: drawn by the app alone — apps/web/test/mermaid.test.ts, e2e/mermaid.spec.ts.
 */
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  knownSecrets.clear();
});
const waterfall = (label = "식비") => ({
  type: "waterfall",
  title: "생활비가 달라진 까닭",
  labels: ["10월", label, "통신"],
  series: [{ name: "생활비", values: [234, 26, -3] }],
  totalLabel: "11월",
  unit: "만 원",
});
const heatmap = {
  type: "heatmap",
  title: "요일별 걸은 시간",
  labels: ["월", "화"],
  series: [
    { name: "오전", values: [10, null] },
    { name: "오후", values: [0, 25] },
  ],
  unit: "분",
};
/** Bars and a goal's line of one unit (#765). */
const goal = {
  type: "combo",
  title: "모은 책과 목표",
  labels: ["1월", "2월"],
  series: [
    { name: "모은 책", values: [12, 21], mark: "bar" },
    { name: "목표", values: [15, 30], mark: "line" },
  ],
  unit: "권",
};
const dumbbell = {
  type: "dumbbell",
  title: "지난달과 이번 달",
  labels: ["식비", "통신"],
  series: [
    { name: "10월", values: [92, 18] },
    { name: "11월", values: [118.5, null] },
  ],
  unit: "만 원",
};
/** Amounts as shares of their row (#765): one row whole, one with a part not known. */
const stacked100 = {
  type: "stacked100",
  title: "달마다 쓴 돈의 구성",
  labels: ["10월", "11월"],
  series: [
    { name: "식비", values: [90, 80] },
    { name: "주거", values: [60, null] },
    { name: "교통", values: [30, 25] },
  ],
  unit: "만 원",
};
const fence = (spec: unknown) => `\`\`\`chart\n${JSON.stringify(spec)}\n\`\`\``;
const diagram = (label = "답변") => `\`\`\`mermaid\nflowchart LR\n  A["질문"] --> B["${label}"]\n\`\`\``;

/** `answers`: what the model writes when asked exactly that — a value in it was never in the user's message (#608). */
async function world(answers: Readonly<Record<string, string>> = {}) {
  const runtime = new FakeRuntime({
    runTools: true,
    script: (input, ...rest) => {
      const text = answers[input.text.trim()];
      return text === undefined ? defaultScript(input, ...rest) : [{ text }];
    },
  });
  const runtimes = new RuntimeRegistry();
  runtimes.register(runtime);
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
    db: createTestDb(),
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const as = (cookie?: string) => ({
    get: (url: string) =>
      app.inject({ url, headers: { host: "localhost:3000", ...(cookie ? { cookie } : {}) } }),
    post: (url: string, payload: object = {}) =>
      app.inject({
        method: "POST",
        url,
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          ...(cookie ? { cookie } : {}),
        },
        payload,
      }),
  });
  const owner = as(f.cookies.owner);
  const c = app.conversations!.create(f.users.owner.id);
  const ask = async (text: string) => {
    const r = await owner.post(`/api/conversations/${c.id}/messages`, { text });
    expect(r.statusCode, r.body).toBe(201);
    const { run } = r.json<{ run: Run }>();
    await expect.poll(() => app.runs!.get(run.id)!.endedAt, { timeout: 10_000 }).not.toBeNull();
    return app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
  };
  /** A Markdown artifact of the owner's, and its public link (or why there is none). */
  const artifact = async (title: string, markdown: string) => {
    await ask(`/artifact markdown ${title}\n${markdown}`);
    return app.artifacts!.list(c.id).find((a) => a.title === title)!.id;
  };
  const link = async (id: string) => {
    const r = await owner.post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    return { status: r.statusCode, body: r.json<CreatePublicLinkResponse & { error?: string }>() };
  };
  return { app, f, c, as, owner, ask, artifact, link };
}
const textOf = (parts: readonly { type: string; text?: unknown }[]) =>
  parts.flatMap((p) => (p.type === "text" ? [String(p.text)] : [])).join("");

describe("a visual block is text of the answer (#412 C3, C9)", () => {
  it("the same block in a live share and a fork; a build from before the waterfall reads each and says it cannot draw it", async () => {
    const w = await world();
    const block = [waterfall(), heatmap, dumbbell, stacked100].map(fence).join("\n\n");
    expect(textOf(await w.ask(`/mdecho\n${block}`))).toBe(block);
    const viewer = w.as(w.f.cookies.shared);
    const share = await w.owner.post(`/api/conversations/${w.c.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const view = await viewer.get(`/api/shares/${share.json<{ id: string }>().id}/view`);
    const fork = await viewer.post(`/api/shares/${share.json<{ id: string }>().id}/fork`);
    expect(fork.statusCode, fork.body).toBe(201);
    const copy = fork.json<{ conversation: { id: string } }>().conversation.id;
    const lists = [
      await w.owner.get(`/api/conversations/${w.c.id}/messages`),
      await viewer.get(`/api/conversations/${copy}/messages`),
    ];

    // The build of `5dbac2e0`, as far as this answer goes: a text part and its nine chart types, kept here as they were.
    const BeforeText = z.object({
      type: z.literal("text"),
      text: z.string(),
      plain: z.literal(true).optional(),
    });
    const BeforeMessage = Message.extend({ parts: z.array(BeforeText) });
    const BEFORE = ["bar", "hbar", "stacked", "line", "area", "pie", "donut", "scatter", "combo"];
    // …and the twelve of `b64559d8`, the build right before the 100% stacked bar (#765).
    const TWELVE = [...BEFORE, "waterfall", "heatmap", "dumbbell"];
    const answers = [
      ...lists.map((r) => BeforeMessage.array().parse(r.json<{ items: unknown }>().items)),
      SharedView.extend({ messages: z.array(BeforeMessage) }).parse(view.json()).messages,
    ].map((messages) => messages.filter((m) => m.role === "assistant").at(-1)!);
    expect(answers).toHaveLength(3);
    for (const { parts } of answers) {
      // As written: this build draws it, the build before finds a type that is none of its nine and shows the code.
      expect(textOf(parts)).toBe(block);
      const sources = textOf(parts)
        .split("\n")
        .filter((l) => l.startsWith("{"));
      expect(sources).toHaveLength(4);
      const types = sources.map((s) => (JSON.parse(s) as { type: string }).type);
      expect(types.filter((t) => !TWELVE.includes(t))).toEqual(["stacked100"]);
      for (const source of sources) {
        expect(parseVisualBlock("chart", source)).toMatchObject({ ok: true });
        expect(BEFORE).not.toContain((JSON.parse(source) as { type: string }).type);
      }
    }
    // What a tab of the build before says of a type it does not know: the words are this build's too, but for the list.
    expect(parseVisualBlock("chart", JSON.stringify({ ...stacked100, type: "stacked200" }))).toEqual({
      ok: false,
      reason: `지원하지 않는 차트 종류예요: "stacked200" — ${[...TWELVE, "stacked100"].join(", ")} 중 하나`,
    });
  });

  it("a Markdown artifact's original and its public link draw it: two drawings, the table with the total, no script", async () => {
    const w = await world();
    const id = await w.artifact("보고", `# 보고\n\n${fence(waterfall())}`);
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      const figure =
        /<figure class="vz vz-chart" data-kind="chart" data-chart="waterfall">.*?<\/figure>/s.exec(
          r.body,
        )![0];
      // Both widths have the unit on its own line (#412 C5) and the total the app added up.
      expect(figure.split(">단위: 만 원</text>")).toHaveLength(3);
      expect(figure.split(">+26</text>")).toHaveLength(3);
      expect(figure.split(">257</text>")).toHaveLength(3);
      expect(figure).toContain('<tr><td>11월</td><td class="n">—</td><td class="n">257</td></tr>');
      expect(figure).toContain("<title>식비\n변화: +26만 원\n여기까지: 260만 원</title>");
      expect(figure).not.toMatch(/<script|<a |<img|src=|url\(/i);
    }
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>()).toMatchObject({ secret: false, externalHosts: [] });
  });

  it("#575: each axis' own unit is whole in a Markdown artifact's original and its public link, in both widths, however long the names", async () => {
    const w = await world();
    const name = "가구원 한 사람이 한 달 동안 먹고 입고 배우는 데 쓴 돈을 더한 값";
    const y = { labels: ["1월", "2월"], yLabel: name, unit: "만 원" };
    const series = [{ name: "값", values: [1, 2] }];
    const specs = [
      ...["bar", "stacked", "hbar", "line", "area"].map((type) => ({ type, ...y, series })),
      {
        ...{ type: "combo", ...y, y2Label: name, unit2: "천 명" },
        series: [
          { name: "가", values: [1, 2], mark: "bar" },
          { name: "나", values: [3, 4], mark: "line", axis: "right" },
        ],
      },
      {
        ...{ type: "scatter", yLabel: name, unit: "만 원", xLabel: name, xUnit: "천 명" },
        series: [{ name: "점", points: [1, 3].map((x) => ({ x, y: x + 1 })) }],
      },
    ];
    const id = await w.artifact("보고", specs.map(fence).join("\n\n"));
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      for (const { type } of specs) {
        const figure = r.body.split(`data-chart="${type}"`)[1]!.split("</figure>")[0]!;
        const drawings = figure.match(/<svg.*?<\/svg>/gs)!;
        expect(drawings).toHaveLength(2);
        // Each unit once, and at its own axis: the left one starts, the right one ends, one under the plot is centred.
        const y = type === "hbar" ? "middle 만 원" : "start 만 원";
        const second = { combo: ["end 천 명"], scatter: ["middle 천 명"] }[type] ?? [];
        for (const d of drawings)
          expect(
            [...d.matchAll(/text-anchor="(\w+)"[^>]*>[^<]*\(([^()<]*)\)<\/text>/g)].map(
              (m) => `${m[1]} ${m[2]}`,
            ),
            type,
          ).toEqual([y, ...second]);
      }
    }
  });

  it("#765: a combo of one axis in a live share, a fork, a Markdown artifact's original and its public link: one scale, its table and hover texts of one unit", async () => {
    const w = await world();
    const block = fence(goal);
    expect(textOf(await w.ask(`/mdecho\n${block}`))).toBe(block);
    // A share and a fork have the block as written.
    const viewer = w.as(w.f.cookies.shared);
    const share = await w.owner.post(`/api/conversations/${w.c.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const { id: shared } = share.json<{ id: string }>();
    const view = SharedView.parse((await viewer.get(`/api/shares/${shared}/view`)).json());
    expect(textOf(view.messages.at(-1)!.parts)).toBe(block);
    const fork = await viewer.post(`/api/shares/${shared}/fork`);
    const copy = fork.json<{ conversation: { id: string } }>().conversation.id;
    const { items } = (await viewer.get(`/api/conversations/${copy}/messages`)).json<{ items: Message[] }>();
    expect(textOf(items.filter((m) => m.role === "assistant").at(-1)!.parts)).toBe(block);
    // The build before asks for both axes (its check, as it was): a tab of it still open shows the code and why.
    const axes = (goal.series as { axis?: string }[]).map((s) => s.axis ?? "left");
    expect(new Set(axes).size < 2).toBe(true);

    const id = await w.artifact("책", `# 책\n\n${block}`);
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      const figure = /<figure class="vz vz-chart" data-kind="chart" data-chart="combo">.*?<\/figure>/s.exec(
        r.body,
      )![0];
      expect(figure.match(/<svg/g)).toHaveLength(2);
      expect(figure).not.toContain("쪽 축");
      expect(figure).toContain("모은 책과 목표 — 막대·선 차트, 항목 2개, 계열 2개");
      expect(figure).toContain("<title>2월\n모은 책: 21권\n목표: 30권</title>");
      expect(figure).toContain('<tr><td>2월</td><td class="n">21</td><td class="n">30</td></tr>');
      expect(figure).not.toMatch(/<script|<a |<img|src=|url\(/i);
    }
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>()).toMatchObject({ secret: false, externalHosts: [] });
  });

  it("a heatmap in a Markdown artifact's original and its public link: the cells without hover texts, their values in the table", async () => {
    const w = await world();
    const id = await w.artifact("걸음", fence(heatmap));
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      const figure = /<figure class="vz vz-chart" data-kind="chart" data-chart="heatmap">.*?<\/figure>/s.exec(
        r.body,
      )![0];
      expect(figure.split(">단위: 분</text>")).toHaveLength(3);
      // Each drawing's own name, and no other `<title>`.
      expect(figure.match(/<title>[^<]*/g)).toEqual(
        Array(2).fill("<title>요일별 걸은 시간 — 히트맵 차트, 행 2개, 열 2개"),
      );
      expect(figure).toContain('<tr><td>월</td><td class="n">10</td><td class="n">0</td></tr>');
      expect(figure).toContain('<tr><td>화</td><td class="n">—</td><td class="n">25</td></tr>');
      expect(figure).not.toMatch(/<script|<a |<img|src=|url\(/i);
    }
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>()).toMatchObject({ secret: false, externalHosts: [] });
  });

  it("a dumbbell in a Markdown artifact's original and its public link: both dots, the change, the table with it", async () => {
    const w = await world();
    const id = await w.artifact("생활비", fence(dumbbell));
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      const figure =
        /<figure class="vz vz-chart" data-kind="chart" data-chart="dumbbell">.*?<\/figure>/s.exec(r.body)![0];
      // In both widths: the unit on its own line, the change, a dot of each side in the key and in the first row.
      expect(figure.split(">단위: 만 원</text>")).toHaveLength(3);
      expect(figure.split(">+26.5</text>")).toHaveLength(3);
      expect(figure.match(/<circle[^>]*--vz-s0/g)).toHaveLength(2 * 3);
      expect(figure.match(/<circle[^>]*--vz-s1/g)).toHaveLength(2 * 2);
      expect(figure).toContain("<title>식비\n10월: 92만 원\n11월: 118.5만 원\n변화: +26.5만 원</title>");
      expect(figure).toContain("<title>통신\n10월: 18만 원\n11월: 값 없음</title>");
      expect(figure).toContain(
        '<tr><td>식비</td><td class="n">92</td><td class="n">118.5</td><td class="n">26.5</td></tr><tr><td>통신</td><td class="n">18</td><td class="n">—</td><td class="n">—</td></tr>',
      );
      expect(figure).not.toMatch(/<script|<a |<img|src=|url\(/i);
    }
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>()).toMatchObject({ secret: false, externalHosts: [] });
  });

  it("#765: a 100% stacked bar in a Markdown artifact's original and its public link: the shares, the total, a row without a bar, the table", async () => {
    const w = await world();
    const id = await w.artifact("구성", fence(stacked100));
    const { status, body } = await w.link(id);
    expect(status).toBe(201);
    for (const r of [await w.owner.get(`/a/${id}/v/1/raw`), await w.as().get(`${body.path}/raw`)]) {
      expect(r.statusCode).toBe(200);
      const figure =
        /<figure class="vz vz-chart" data-kind="chart" data-chart="stacked100">.*?<\/figure>/s.exec(
          r.body,
        )![0];
      // In both widths: what the axis is and the unit, each on its own line, the shares on the bars, the total.
      for (const t of [
        "비중 (%) · 오른쪽 숫자는 합계",
        "단위: 만 원",
        "50%",
        "33.3%",
        "16.7%",
        "180",
        "빈 값 있음",
      ])
        expect(figure.split(`>${t}</text>`), t).toHaveLength(3);
      expect(figure).toContain(
        "<title>10월\n식비: 90만 원 · 50%\n주거: 60만 원 · 33.3%\n교통: 30만 원 · 16.7%\n합계: 180만 원</title>",
      );
      expect(figure).toContain("<title>11월\n식비: 80만 원\n주거: 값 없음\n교통: 25만 원</title>");
      const cells = (...v: string[]) => v.map((x) => `<td class="n">${x}</td>`).join("");
      expect(figure).toContain(
        `<tr><td>10월</td>${cells("90", "50%", "60", "33.3%", "30", "16.7%", "180")}</tr>` +
          `<tr><td>11월</td>${cells("80", "—", "—", "—", "25", "—", "—")}</tr>`,
      );
      expect(figure).not.toMatch(/<script|<a |<img|src=|url\(/i);
    }
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>()).toMatchObject({ secret: false, externalHosts: [] });
  });
});

describe("a registered value in a visual block (#412 C8)", () => {
  // The names of a heatmap's rows and columns, of a dumbbell's two sides and of a 100% stack's parts are in its table too.
  const named = (spec: typeof heatmap | typeof dumbbell | typeof stacked100, name: string) => ({
    ...spec,
    labels: [name, spec.labels[1]!],
    series: [{ ...spec.series[0]!, name }, ...spec.series.slice(1)],
  });
  it("is masked in the answer, a Markdown artifact and a deck; one registered later stops the public link", async () => {
    const secret = `SynthChart${crypto.randomUUID().slice(0, 8)}`;
    const later = `SynthLater${crypto.randomUUID().slice(0, 8)}`;
    const drawn = (name: string) => [
      waterfall(name),
      ...[heatmap, dumbbell, stacked100].map((spec) => named(spec, name)),
    ];
    const block = drawn(secret).map(fence).join("\n\n");
    // The model writes it: in the user's own message it would be masked before a run is asked anything.
    const w = await world({ "차트로 그려 줘": block, "나중 것도": fence(named(dumbbell, later)) });
    // `fresh`: no background pass over the stored rows, which would mask what the save itself had not.
    knownSecrets.add(secret, { fresh: true });
    const answer = textOf(await w.ask("차트로 그려 줘"));
    expect(answer).toBe(block.replaceAll(secret, KNOWN_PLACEHOLDER));
    // Still charts: the masked name is a name.
    const sources = answer.split("\n").filter((l) => l.startsWith("{"));
    expect(sources.map((s) => parseVisualBlock("chart", s).ok)).toEqual([true, true, true, true]);
    expect(textOf(await w.ask("나중 것도"))).toContain(later);

    const scope = { userId: w.f.users.owner.id, conversationId: w.c.id, runId: "none" };
    const masked = w.app.artifacts!.create(scope, { kind: "markdown", title: "가린 것", content: block });
    const deck = w.app.artifacts!.create(scope, { kind: "html", title: "발표", slides: ["# 하나", block] });
    // As stored: what is read later is masked once more, so it would not tell.
    for (const { version } of [masked, deck]) {
      expect(version.content).not.toContain(secret);
      expect(version.content).toContain(KNOWN_PLACEHOLDER);
    }
    for (const id of [masked.artifact.id, deck.artifact.id]) {
      const raw = await w.owner.get(`/a/${id}/v/1/raw`);
      expect(raw.statusCode).toBe(200);
      expect(raw.body).not.toContain(secret);
      expect(raw.body).toContain(KNOWN_PLACEHOLDER);
      expect(raw.body).toContain('data-chart="waterfall"');
      const table = raw.body.split('data-chart="heatmap"')[1]!.split("<table>")[1]!;
      expect(table).toContain(`${KNOWN_PLACEHOLDER} (분)</th>`);
      expect(table).toContain(`<td>${KNOWN_PLACEHOLDER}</td>`);
      const own = raw.body.split('data-chart="dumbbell"')[1]!;
      expect(own).toContain(`<title>${KNOWN_PLACEHOLDER}\n${KNOWN_PLACEHOLDER}: 92만 원\n11월: 118.5만 원`);
      expect(own.split("<table>")[1]).toContain(`${KNOWN_PLACEHOLDER} (만 원)</th>`);
      const parts = raw.body.split('data-chart="stacked100"')[1]!;
      expect(parts).toContain(`<title>${KNOWN_PLACEHOLDER}\n${KNOWN_PLACEHOLDER}: 90만 원 · 50%\n`);
      expect(parts.split("<table>")[1]).toContain(`${KNOWN_PLACEHOLDER} 비중</th>`);
    }

    const open: { id: string; path: string }[] = [];
    for (const spec of drawn(later)) {
      const id = await w.artifact("나중 것", fence(spec));
      open.push({ id, path: (await w.link(id)).body.path });
    }
    for (const { path } of open) expect((await w.as().get(`${path}/raw`)).body).toContain(later);
    knownSecrets.add(later, { fresh: true });
    const sent = await w.owner.get(`/api/conversations/${w.c.id}/messages`);
    expect(sent.body).not.toContain(later);
    expect(sent.json<{ items: Message[] }>().items.map((m) => textOf(m.parts))).toContain(
      fence(named(dumbbell, KNOWN_PLACEHOLDER)),
    );
    for (const { id, path } of open) {
      const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
      expect(check.json<PublicLinkCheck>().secret).toBe(true);
      expect(await w.link(id)).toMatchObject({ status: 422, body: { error: "public_link_secret" } });
      expect((await w.as().get(`${path}/raw`)).body).not.toContain(later);
    }
  });
});

describe("a diagram is text of the answer too (#608)", () => {
  it("#608: a diagram in a live share and a fork is the code as written, and a build from before the diagrams reads it as text", async () => {
    const w = await world();
    const block = diagram();
    expect(textOf(await w.ask(`/mdecho\n${block}`))).toBe(block);
    const viewer = w.as(w.f.cookies.shared);
    const share = await w.owner.post(`/api/conversations/${w.c.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const view = await viewer.get(`/api/shares/${share.json<{ id: string }>().id}/view`);
    const fork = await viewer.post(`/api/shares/${share.json<{ id: string }>().id}/fork`);
    expect(fork.statusCode, fork.body).toBe(201);
    const copy = fork.json<{ conversation: { id: string } }>().conversation.id;
    const lists = [
      await w.owner.get(`/api/conversations/${w.c.id}/messages`),
      await viewer.get(`/api/conversations/${copy}/messages`),
    ];
    // Before #182, as far as this conversation goes: text parts. Strict: the diagram adds nothing beside its text. Every
    // message of both lists and the whole shared view are read, as that build does.
    const BeforeText = z.strictObject({ type: z.literal("text"), text: z.string() });
    const BeforeMessage = Message.extend({ parts: z.array(BeforeText) });
    const read = [
      ...lists.map((r) => BeforeMessage.array().parse(r.json<{ items: unknown }>().items)),
      SharedView.extend({ messages: z.array(BeforeMessage) }).parse(view.json()).messages,
    ];
    expect(read).toHaveLength(3);
    for (const messages of read)
      expect(messages.map((m) => [m.role, textOf(m.parts)])).toEqual([
        ["user", `/mdecho\n${block}`],
        ["assistant", block],
      ]);
  });

  it("#608: a registered value in a diagram is masked in the stored answer; one registered later in every answer sent after, and it stops the public link", async () => {
    const secret = `SynthFlow${crypto.randomUUID().slice(0, 8)}`;
    const later = `SynthLater${crypto.randomUUID().slice(0, 8)}`;
    const w = await world({ "흐름을 그려 줘": diagram(`${secret} 그리고 ${later}`) });
    // `fresh`: no background pass over the stored rows, which would mask what the save itself had not.
    knownSecrets.add(secret, { fresh: true });
    // The row as stored (`ask` reads it past the masks of a response).
    expect(textOf(await w.ask("흐름을 그려 줘"))).toBe(diagram(`${KNOWN_PLACEHOLDER} 그리고 ${later}`));
    const sent = async () => {
      const r = await w.owner.get(`/api/conversations/${w.c.id}/messages`);
      expect(r.statusCode).toBe(200);
      return r.json<{ items: Message[] }>().items.map((m) => [m.role, textOf(m.parts)]);
    };
    expect(await sent()).toEqual([
      ["user", "흐름을 그려 줘"],
      ["assistant", diagram(`${KNOWN_PLACEHOLDER} 그리고 ${later}`)],
    ]);

    const open = await w.artifact("나중 것", diagram(later));
    const made = await w.link(open);
    expect(made.status).toBe(201);
    // The public page has the code, not a picture.
    const before = await w.as().get(`${made.body.path}/raw`);
    expect(before.body).toContain(later);
    expect(before.body).not.toMatch(/<svg|<img/i);
    knownSecrets.add(later, { fresh: true });
    expect((await sent())[1]).toEqual([
      "assistant",
      diagram(`${KNOWN_PLACEHOLDER} 그리고 ${KNOWN_PLACEHOLDER}`),
    ]);
    const check = await w.owner.get(`/api/artifacts/${open}/public-links/check?version=1`);
    expect(check.json<PublicLinkCheck>().secret).toBe(true);
    expect(await w.link(open)).toMatchObject({ status: 422, body: { error: "public_link_secret" } });
    expect((await w.as().get(`${made.body.path}/raw`)).body).not.toContain(later);
  });
});
