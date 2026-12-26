import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent, RuntimeSession, StartContext } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";
import { CodexAdapter, CODEX_MODELS } from "../src/runtime/codex.js";
import { knownSecrets } from "../src/secrets/known.js";
import { replayQuery, sdk, type RecordedTurn, type ReplayLog } from "./helpers/claude-replay.js";
import { cx, newLog, replaySpawn } from "./helpers/codex-replay.js";

/**
 * #290: the note each adapter keeps per session (`<dir>-meta/<id>.json`, `runtime/forget.ts` `writeMeta`) is masked as
 * it is written. Recorded runtimes and synthetic values only. A note that is not kept: `context-replay.test.ts`.
 */
const undo: (() => void)[] = [];
afterEach(() => {
  while (undo.length) undo.pop()!();
});
const register = (v: string) => {
  knownSecrets.add(v);
  undo.push(() => knownSecrets.remove(v));
};
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "session-notes-"));
  undo.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const VALUE = "synthetic-note-value-290";
/** A text whose JSON form (not the text itself) is `JSON_FORM`. */
const JSON_TEXT = "synthetic\nnote-value";
const JSON_FORM = "synthetic\\nnote-value";
/** Every kind of character JSON writes its own way. */
const PLAIN = 'You are Agent Lee.\n\t"따옴표" \\ 역슬래시 \u0001 🙂 \ud83d 끝';

const context = (o: Partial<StartContext> = {}): StartContext => ({
  conversationId: "c",
  userId: "u",
  systemPrompt: PLAIN,
  model: "claude-haiku-5-5",
  tools: ["echo_time"],
  history: [],
  mcp: { url: "http://127.0.0.1:45678/mcp", token: "t" },
  ...o,
});
const said = (text: string): StartContext["history"] => [{ role: "user", parts: [{ type: "text", text }] }];
const noteFile = (root: string, id: string) => path.join(root, "conn-meta", `${id}.json`);

/** The Claude adapter on a recording whose session costs `costs[n]` in all after its n-th turn. */
function claude(o: { costs?: number[]; opening?: () => void; answering?: () => void } = {}) {
  const root = tmp();
  const log: ReplayLog = { options: [], prompts: [], interrupts: 0, closes: 0 };
  const costs = o.costs ?? [0.25];
  const turn = (i: number): RecordedTurn => ({
    messages: [
      sdk.init({ session: "s" }),
      sdk.delta("ok"),
      { ...sdk.result(), total_cost_usd: costs[i] } as ReturnType<typeof sdk.result>,
    ],
  });
  const adapter = new ClaudeAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-ant-api03-TESTKEY" },
    }),
    query: replayQuery(Object.fromEntries(costs.map((_, i) => [`q${i}`, turn(i)])), log),
    egress: {
      endpoint: async () => {
        o.opening?.();
        return { port: 1, url: "http://127.0.0.1:1" };
      },
    },
  });
  const ask = async (s: RuntimeSession, i = 0) => {
    const out: RuntimeEvent[] = [];
    for await (const e of s.turn({ text: `q${i}`, model: "claude-haiku-5-5" }).events) {
      out.push(e);
      if (e.type === "text_delta") o.answering?.();
    }
    await s.close();
    return out.flatMap((e) => (e.type === "usage" ? [e.costUsd] : []));
  };
  const note = (s: RuntimeSession) => fs.readFileSync(noteFile(root, s.externalSessionId), "utf8");
  const prompts = () => log.options.map((x) => String(x.systemPrompt));
  return { root, adapter, ask, note, prompts };
}

function codex() {
  const root = tmp();
  const log = newLog();
  const adapter = new CodexAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-proj-TESTKEYxxxxxxxxxxxxxx" },
    }),
    spawn: replaySpawn({ q0: cx.answer("ok") }, log),
    executable: "/nonexistent/codex",
    bundledCatalog: async () => ({ models: CODEX_MODELS.map((m) => ({ slug: m.id })) }),
  });
  /** Opens a session and closes it: its note's text and its id. */
  const open = async (o: Partial<StartContext>) => {
    const s = await adapter.start(context({ model: "gpt-6.1-sol", ...o }));
    await s.close();
    return { id: s.externalSessionId, note: fs.readFileSync(noteFile(root, s.externalSessionId), "utf8") };
  };
  return { root, log, adapter, open };
}

describe("a session's note holds no value known when it is written (#290 C4, C5)", () => {
  it("Claude: known by the time it opens — neither the note nor the prompt given has it, and they are the same", async () => {
    const c = claude({ opening: () => register(VALUE) });
    const s = await c.adapter.start(context({ history: said(`앞 ${VALUE} 뒤`) }));
    const first = c.note(s);
    await c.ask(s);
    expect(first).not.toContain(VALUE);
    expect(first).toContain("앞 [숨김] 뒤");
    expect(c.prompts()).toEqual([(JSON.parse(first) as { systemPrompt: string }).systemPrompt]);
  });

  it("Claude: known during the answer — masked when the note is written again; a resume sends that note's", async () => {
    let on = true;
    const c = claude({ costs: [0.25, 0.5], answering: () => on && register(VALUE) });
    const s = await c.adapter.start(context({ history: said(`앞 ${VALUE} 뒤`) }));
    expect(c.note(s)).toContain(VALUE); // not known yet
    await c.ask(s);
    on = false;
    const after = c.note(s);
    expect(after).not.toContain(VALUE);
    expect(JSON.parse(after)).toMatchObject({ costUsd: 0.25 });
    await c.ask(await c.adapter.resume(s.externalSessionId, context()), 1);
    expect(c.prompts()[1]).toBe((JSON.parse(after) as { systemPrompt: string }).systemPrompt);
    expect(c.prompts()[1]).toContain("앞 [숨김] 뒤");
  });

  it("Claude: checked as the JSON text it is stored as; the prompt given is still the note's", async () => {
    register(JSON_FORM);
    const c = claude();
    const s = await c.adapter.start(context({ systemPrompt: `앞 ${JSON_TEXT} 뒤` }));
    const first = c.note(s);
    await c.ask(s);
    expect(first).not.toContain(JSON_FORM);
    expect(c.note(s)).not.toContain(JSON_FORM);
    expect(c.prompts()).toEqual([(JSON.parse(first) as { systemPrompt: string }).systemPrompt]);
  });

  it("Claude: no note kept as it opens — the prompt given is masked all the same, and so is the note kept later", async () => {
    register('","costUsd":0}'); // over the opening note's own JSON syntax
    const c = claude({ opening: () => register(VALUE) });
    const s = await c.adapter.start(context({ history: said(`앞 ${VALUE} 뒤`) }));
    expect(fs.existsSync(noteFile(c.root, s.externalSessionId))).toBe(false);
    expect(await c.ask(s)).toEqual([0.25]);
    expect(c.prompts()[0]).toContain("앞 [숨김] 뒤");
    expect(JSON.parse(c.note(s))).toEqual({ systemPrompt: c.prompts()[0], costUsd: 0.25 });
  });

  it("Codex: known by the time the thread has started, and as the JSON text it is stored as", async () => {
    const c = codex();
    const a = await c.open({
      systemPrompt: `지침 ${VALUE}`,
      history: said(`앞 ${VALUE} 뒤`),
      sessionStarted: () => register(VALUE),
    });
    expect(a.note).not.toContain(VALUE);
    expect(JSON.parse(a.note)).toMatchObject({
      instructions: "지침 [숨김]",
      history: expect.stringContaining("앞 [숨김] 뒤") as string,
    });
    register(JSON_FORM);
    const b = await c.open({ systemPrompt: `앞 ${JSON_TEXT} 뒤` });
    expect(b.note).not.toContain(JSON_FORM);
    expect(JSON.parse(b.note)).toMatchObject({ history: "" });
  });
});

describe("a note without a known value is as it was (#290 C7)", () => {
  for (const known of [false, true])
    it(`byte for byte, and private to the server (${known ? "other values" : "no value"} registered)`, async () => {
      if (known) register(VALUE);
      const c = claude();
      const s = await c.adapter.start(context());
      expect(c.note(s)).toBe(JSON.stringify({ systemPrompt: PLAIN, costUsd: 0 }));
      await c.ask(s);
      expect(c.note(s)).toBe(JSON.stringify({ systemPrompt: PLAIN, costUsd: 0.25 }));
      expect(c.prompts()).toEqual([PLAIN]);
      const x = codex();
      const t = await x.open({});
      expect(t.note).toBe(JSON.stringify({ instructions: PLAIN, history: "" }));
      for (const [root, id] of [
        [c.root, s.externalSessionId],
        [x.root, t.id],
      ] as const) {
        const f = noteFile(root, id);
        expect(fs.statSync(f).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(f)).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(path.dirname(f))).toEqual([path.basename(f)]);
      }
    });

  it("Claude: a resume sends the same prompt and reports only what its turn added to the cost", async () => {
    register(VALUE);
    const c = claude({ costs: [0.25, 0.75] });
    const s = await c.adapter.start(context({ history: said("관심 종목은 삼성전자") }));
    expect(await c.ask(s)).toEqual([0.25]);
    expect(await c.ask(await c.adapter.resume(s.externalSessionId, context()), 1)).toEqual([0.5]);
    expect(c.prompts()[1]).toBe(c.prompts()[0]);
    expect(c.prompts()[0]).toContain("관심 종목은 삼성전자");
  });

  it("Codex: a resume sends the same instructions", async () => {
    register(VALUE);
    const c = codex();
    const { id } = await c.open({});
    await (await c.adapter.resume(id, context({ model: "gpt-6.1-sol" }))).close();
    const sent = (method: string) => c.log.requests.find((r) => r.method === method)!.params.baseInstructions;
    expect(sent("thread/resume")).toBe(sent("thread/start"));
  });
});
