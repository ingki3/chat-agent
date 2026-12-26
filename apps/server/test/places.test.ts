import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanPlaceText,
  inKorea,
  isPlaceMapUrl,
  REDACTED,
  SKILL_REDACTED,
  PLACE_LIMITS,
  placeMapUrl,
  placeQuery,
  placeTablePart,
} from "@agentlee/shared";
import {
  MAP_PLACES_DESCRIPTION,
  MAP_PLACES_SKILL,
  placeListOf,
  SELFTEST_SKILL,
  type BundledSkill,
} from "@agentlee/mcp-tools/skills";
import { UserStore } from "../src/auth/users.js";
import { AppEvents } from "../src/events.js";
import { ConversationStore } from "../src/conversations/store.js";
import { createTestDb } from "../src/db/client.js";
import { McpTokens } from "../src/isolation/tokens.js";
import {
  McpService,
  PLACES_FIXED,
  PLACES_FOUND,
  PLACES_HIDDEN,
  PLACES_SHOWN,
  type SkillRunner,
} from "../src/mcp/service.js";
import { SkillSwitches } from "../src/mcp/switches.js";
import { ErrorLog } from "../src/observability/errors.js";
import { SKILL_CODES } from "../src/observability/policy.js";
import type { EventLogger } from "../src/logging.js";
import { PlaceLists, RUNS_MAX } from "../src/places/lists.js";
import { fixturePlaceOutput, fixturePlacesSkill, FIXTURE_PLACES } from "../src/runtime/fake-places.js";
import { callOurTool } from "./helpers/live-mcp.js";

/**
 * #362 — the place search as the server takes it: the search words (C9), the skill's output checked again and its
 * failures as codes (C7·C9), what the model gets and what is kept for the answer's list (C1·C16), who gets the tool
 * and how many calls (C10). And #429: a search finds candidates, the model chooses the answer's one list among them
 * once. Synthetic outputs only — no python, no key, no network (S3).
 */

const SKILL = "skill_map-places-skill";
/** A checked place, for another answer's search. */
const FIXTURE_AT = {
  name: "합성 가게",
  category: "",
  address: "주소",
  roadAddress: "",
  lat: null,
  lng: null,
};
const places: BundledSkill = {
  ...MAP_PLACES_SKILL,
  dir: "/nonexistent",
  entry: "/nonexistent/map_places.py",
};

describe("search words (#362 C9): the skill's own rule — spaces folded, no control or format character, 1–100", () => {
  it("folds spaces and keeps ordinary words", () => {
    expect(placeQuery("  서울역   근처 카페 ")).toBe("서울역 근처 카페");
    expect(placeQuery("가".repeat(100))).toBe("가".repeat(100));
    expect(placeQuery(`${"가".repeat(50)}      ${"나".repeat(49)}`)).toBe(
      `${"가".repeat(50)} ${"나".repeat(49)}`,
    );
  });
  it("refuses blank, control and format characters, and more than 100 characters after folding", () => {
    for (const bad of [
      "",
      "   ",
      "\t\n",
      "카페\u0007",
      "카페​",
      "카페‮역",
      "카\u0085페",
      "가".repeat(101),
      7,
    ])
      expect(placeQuery(bad), JSON.stringify(bad)).toBeUndefined();
  });
  it("the definition refuses them before anything runs (`args` undefined → skill_bad_input)", () => {
    expect(MAP_PLACES_SKILL.args({ query: "   " })).toBeUndefined();
    expect(MAP_PLACES_SKILL.args({ query: "카페​" })).toBeUndefined();
    expect(MAP_PLACES_SKILL.args({ query: " 서울역  카페 ", count: 3, sort: "reviews" })).toEqual([
      "search",
      "--query=서울역 카페",
      "--count=3",
      "--sort=reviews",
      "--timeout=10",
    ]);
    expect(MAP_PLACES_SKILL.args({ query: "서울역" })).toEqual([
      "search",
      "--query=서울역",
      `--count=${PLACE_LIMITS.perList}`,
      "--sort=relevance",
      "--timeout=10",
    ]);
  });
});

describe("the skill's output checked again (#362 C7·C9, `placeListOf`)", () => {
  it("the skill's own failures are failures, by a fixed code — never a success", () => {
    const code = (doc: unknown) => placeListOf(doc);
    expect(code({ ok: false, error: "http_error", status: 401 })).toEqual({
      kind: "error",
      code: "place_auth",
    });
    expect(code({ ok: false, error: "http_error", status: 403 })).toEqual({
      kind: "error",
      code: "place_auth",
    });
    expect(code({ ok: false, error: "http_error", status: 429 })).toEqual({
      kind: "error",
      code: "place_quota",
    });
    expect(code({ ok: false, error: "http_error", status: 503 })).toEqual({
      kind: "error",
      code: "place_unavailable",
    });
    expect(code({ ok: false, error: "http_error", status: 404 })).toEqual({
      kind: "error",
      code: "skill_failed",
    });
    expect(code({ ok: false, error: "timeout" })).toEqual({ kind: "error", code: "place_unavailable" });
    expect(code({ ok: false, error: "network_error" })).toEqual({ kind: "error", code: "place_unavailable" });
    expect(code({ ok: false, error: "malformed_response" })).toEqual({
      kind: "error",
      code: "place_bad_response",
    });
    expect(code({ ok: false, error: "missing_credentials" })).toEqual({
      kind: "error",
      code: "skill_unconfigured",
    });
    expect(code({ ok: false, error: "internal_error" })).toEqual({ kind: "error", code: "skill_failed" });
    // The skill's word never reaches a property of the code table's prototype.
    for (const error of ["toString", "__proto__", "constructor", "hasOwnProperty"])
      expect(code({ ok: false, error }), error).toEqual({ kind: "error", code: "skill_failed" });
    expect(code({ ok: true })).toEqual({ kind: "error", code: "place_bad_response" });
    expect(code("text")).toEqual({ kind: "error", code: "place_bad_response" });
    // Every code is one the log and the admin's failure list keep.
    for (const c of ["place_auth", "place_quota", "place_unavailable", "place_bad_response"])
      expect(SKILL_CODES.has(c)).toBe(true);
  });

  it("none found is empty", () => {
    expect(placeListOf(fixturePlaceOutput("없는 장소"))).toEqual({ kind: "empty" });
  });

  it("odd values: cleaned, bounded, coordinates only inside Korea, nameless dropped, five at most", () => {
    const r = placeListOf(fixturePlaceOutput("이상한 값"));
    if (r.kind !== "places") throw new Error(r.kind);
    expect(r.places).toHaveLength(PLACE_LIMITS.perList);
    const [tagged, long, ...rest] = r.places;
    // Tags out, references decoded, control and format characters out (a control is a space).
    expect(tagged!.name).toBe("합성 & 가게 이름");
    expect(tagged!.category).toBe("음식점>한식");
    // Outside Korea: no coordinates.
    expect([tagged!.lat, tagged!.lng]).toEqual([null, null]);
    expect([...long!.name]).toHaveLength(PLACE_LIMITS.name);
    expect([...long!.address]).toHaveLength(PLACE_LIMITS.address);
    // Coordinates that are not numbers: none.
    expect([long!.lat, long!.lng]).toEqual([null, null]);
    // The place with neither a name nor an address is not listed; the next five are, up to five in all.
    expect(rest.map((p) => p.name)).toEqual(["합성 여섯 곳 1", "합성 여섯 곳 2", "합성 여섯 곳 3"]);
    // The provider's links are not carried at all.
    expect(JSON.stringify(r)).not.toMatch(/35\.6812|javascript|mapUrl|link/);
  });

  it("cleanPlaceText: references that spell tags stay text, numeric references decode, bounded first", () => {
    expect(cleanPlaceText("&lt;b&gt;굵게&lt;/b&gt;", 100)).toBe("<b>굵게</b>");
    expect(cleanPlaceText("A&#38;B &#x26; C", 100)).toBe("A&B & C");
    expect(cleanPlaceText("\u0000가\u0001\u0002나", 100)).toBe("가 나");
    expect(cleanPlaceText(42, 100)).toBe("");
    expect(cleanPlaceText(`${"가".repeat(5000)}`, 100)).toBe("가".repeat(100));
  });
});

describe("links: the server's own (#362 C1·C9, 보충 ②)", () => {
  it("coordinates when known, else the name and road (else lot) address; none when nothing to search for", () => {
    expect(placeMapUrl({ lat: 37.5547, lng: 126.9707, name: "카페", address: "", roadAddress: "" })).toBe(
      "https://www.google.com/maps/search/?api=1&query=37.5547000%2C126.9707000",
    );
    const text = placeMapUrl({
      lat: null,
      lng: null,
      name: "합성 빵집",
      address: "주소 1",
      roadAddress: "",
    })!;
    expect(new URL(text).searchParams.get("query")).toBe("합성 빵집 주소 1");
    expect(placeMapUrl({ lat: null, lng: null, name: "", address: "", roadAddress: "" })).toBeNull();
    // Outside Korea counts as no coordinates.
    const far = placeMapUrl({ lat: 35.6, lng: 139.7, name: "먼 곳", address: "", roadAddress: "" })!;
    expect(new URL(far).searchParams.get("query")).toBe("먼 곳");
  });
  it("round 3: the link's 150 characters are decided first — a mask that starts in them makes no link, one past them leaves it", () => {
    const at = (k: number, mark: string) => {
      // Name (2) + space + "주소 " (3): the mask at `k`.
      const address = `주소 ${"가".repeat(k - 6)}${mark} 1-1`;
      return placeMapUrl({ lat: null, lng: null, name: "가게", address, roadAddress: "" });
    };
    for (const mark of [REDACTED, SKILL_REDACTED]) {
      expect(at(17, mark), mark).toBeNull();
      // Its first character the last one of the 150: cut by their end, it still starts in them.
      expect(at(149, mark), mark).toBeNull();
      // Just past them: the link searches the 150 characters before it — as it would with the secret unmasked.
      const url = at(150, mark);
      expect(url, mark).toBe(at(150, "synthSecretValue"));
      expect(new URL(url!).searchParams.get("query")).toBe(`가게 주소 ${"가".repeat(144)}`);
    }
  });
  it("the screen shows only that form as a link", () => {
    expect(isPlaceMapUrl("https://www.google.com/maps/search/?api=1&query=37.5%2C126.9")).toBe(true);
    for (const bad of [
      "http://www.google.com/maps/search/?api=1&query=x",
      "https://maps.google.com/maps/search/?api=1&query=x",
      "https://www.google.com/maps/place/?api=1&query=x",
      "https://www.google.com/maps/search/?api=1&query=x&extra=1",
      "https://www.google.com/maps/search/?api=1&query=",
      "https://user@www.google.com/maps/search/?api=1&query=x",
      "https://www.google.com/maps/search/?api=1&query=x#frag",
      "javascript:alert(1)",
      "[숨김]",
    ])
      expect(isPlaceMapUrl(bad), bad).toBe(false);
  });
  it("the table part: rows by number, the map field row by row — whether or not any place has coordinates", () => {
    const nocoords = placeListOf(fixturePlaceOutput("좌표 없는 장소"));
    if (nocoords.kind !== "places") throw new Error(nocoords.kind);
    const part = placeTablePart(nocoords.places, "2026-12-19 10:00 KST");
    expect(part.rows.map((r) => r.n)).toEqual([1, 2]);
    expect(part.map.places.every((p) => p.lat === null && isPlaceMapUrl(p.url))).toBe(true);
    expect(inKorea(37.5, 127)).toBe(true);
  });
});

describe("McpService: the place search tool (#362)", () => {
  const closers: (() => Promise<unknown> | unknown)[] = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  const setup = (
    o: {
      output?: (query: string) => unknown;
      switches?: SkillSwitches;
      before?: () => Promise<void>;
      now?: () => Date;
    } = {},
  ) => {
    const db = createTestDb();
    /** Every log record the service writes: its level, event name and fields. */
    const logs: { level: string; event: string; fields: Record<string, unknown> }[] = [];
    const log = Object.fromEntries(
      (["info", "warn", "error"] as const).map((level) => [
        level,
        (fields: Record<string, unknown>, event: string) => logs.push({ level, event, fields }),
      ]),
    ) as unknown as EventLogger;
    const errors = new ErrorLog(db);
    const users = new UserStore(db, new AppEvents());
    const adult = users.create({ email: "a@example.com", name: "어른", role: "member", passwordHash: "x" });
    const teen = users.create({ email: "t@example.com", name: "청소년", role: "member", passwordHash: "x" });
    users.setYouth(teen.id, true);
    const listed = users.create({ email: "l@example.com", name: "목록", role: "member", passwordHash: "x" });
    users.setSkills(listed.id, ["search-google"]);
    const conversations = new ConversationStore(db);
    const c = conversations.create(adult.id);
    const calls: Record<string, unknown>[] = [];
    const run: SkillRunner = async (_s, input) => {
      calls.push(input);
      await o.before?.();
      const q = placeQuery(input.query) ?? "";
      return { ok: true, output: structuredClone(o.output ? o.output(q) : fixturePlaceOutput(q)) };
    };
    const tokens = new McpTokens();
    // The random part of the ids is a count here: "000001", "000002", … — a made-up id is never one of them.
    let tag = 0;
    const lists = new PlaceLists(() => String(++tag).padStart(6, "0"));
    const svc = new McpService(tokens, users, {
      skills: [SELFTEST_SKILL, places],
      python: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
      runSkill: run,
      places: lists,
      log,
      errors,
      now: o.now ?? (() => new Date("2026-12-19T01:00:00Z")),
      ...(o.switches ? { switches: o.switches } : {}),
    });
    closers.push(() => svc.close());
    const scope = { userId: adult.id, conversationId: c.id, runId: crypto.randomUUID() };
    const call = async (args: unknown, s = scope) => {
      const { url } = await svc.endpoint();
      const r = await callOurTool(url, tokens.issue(s), SKILL, args);
      const text = r.content[0]!.text!;
      let out: Record<string, unknown>;
      try {
        out = JSON.parse(text) as Record<string, unknown>;
      } catch {
        out = { text };
      }
      return { isError: r.isError, out };
    };
    /** A search's candidate ids, as the model got them. */
    const search = async (query = "서울역 근처 카페", s = scope) => {
      const r = await call({ query }, s);
      expect(r.isError, query).toBe(false);
      return (r.out.places as { id: string }[]).map((p) => p.id);
    };
    return { svc, tokens, users, lists, scope, call, search, calls, adult, teen, listed, logs, errors, c };
  };
  const refused = { isError: true, out: { error: "skill_bad_input" } };

  it("places: the model gets ids, names, categories and addresses only; the chosen ones are kept for the answer", async () => {
    const { call, lists, scope } = setup();
    const r = await call({ query: "서울역 근처 카페" });
    expect(r.isError).toBe(false);
    const ids = (r.out.places as { id: string }[]).map((p) => p.id);
    expect(ids[0]).toMatch(/^[0-9a-f]{6}-1$/);
    expect(ids).toEqual([1, 2, 3].map((n) => `${ids[0]!.slice(0, 6)}-${n}`));
    expect(r.out).toEqual({
      count: 3,
      places: [
        {
          id: ids[0],
          name: "합성 카페 역앞점",
          category: "카페,디저트",
          address: "서울특별시 중구 합성대로 1",
        },
        { id: ids[1], name: "합성 서점", category: "서점", address: "서울특별시 용산구 예시로 22" },
        { id: ids[2], name: "합성 빵집", category: "베이커리", address: "서울특별시 중구 합성동 3-3" },
      ],
      shown: PLACES_FOUND,
    });
    expect(JSON.stringify(r.out)).not.toMatch(/37\.55|126\.97|google|lat|lng/);
    // Candidates only: nothing for the answer until some are chosen (#429 C2).
    expect(lists.take(scope.runId)).toEqual([]);
    expect(await call({ show: ids })).toEqual({
      isError: false,
      out: { count: 3, places: ids.map((id, i) => ({ n: i + 1, id })), shown: PLACES_SHOWN },
    });
    const kept = lists.take(scope.runId);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.asOf).toBe("2026-12-19 10:00 KST");
    expect(kept[0]!.places.map((p) => [p.lat, p.lng])).toEqual([
      [37.5547, 126.9707],
      [37.5512, 126.9688],
      [null, null],
    ]);
    // Handed out once.
    expect(lists.take(scope.runId)).toEqual([]);
  });

  it("failures are failures with their codes; none found is the server's own empty result; neither is kept", async () => {
    const { call, lists, scope } = setup();
    for (const [words, code] of [
      ["실패 401", "place_auth"],
      ["실패 403", "place_auth"],
      ["실패 429", "place_quota"],
      ["실패 500", "place_unavailable"],
      ["실패 시간 초과", "place_unavailable"],
      ["실패 연결", "place_unavailable"],
      ["실패 형식", "place_bad_response"],
    ] as const) {
      const r = await call({ query: words }, { ...scope, runId: crypto.randomUUID() });
      expect(r, words).toEqual({ isError: true, out: { error: code } });
    }
    const none = await call({ query: "없는 장소" });
    expect(none).toEqual({ isError: false, out: { count: 0, places: [] } });
    expect(lists.take(scope.runId)).toEqual([]);
  });

  it("refused search words never reach the skill", async () => {
    const { call, calls } = setup();
    for (const query of ["   ", "카페​", "가".repeat(101)])
      expect(await call({ query })).toEqual({ isError: true, out: { error: "skill_bad_input" } });
    expect(calls).toEqual([]);
  });

  it("a list made before the stop is still handed out; a call that ends after it keeps nothing (C16 b·c)", async () => {
    let started!: () => void;
    const begun = new Promise<void>((res) => (started = res));
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let hold = false;
    const { call, search, lists, scope, tokens } = setup({
      before: async () => {
        if (!hold) return;
        started();
        await gate;
      },
    });
    // (b) Made before the stop: the run manager still gets it during the grace period.
    const ids = await search();
    expect((await call({ show: [ids[0]!] })).isError).toBe(false);
    // (c) The next call is in the skill when the run is stopped, and ends after it.
    hold = true;
    const pending = call({ query: "서울역 근처 카페" });
    await begun;
    tokens.revokeRun(scope.runId);
    release();
    expect((await pending).isError).toBe(true);
    const kept = lists.take(scope.runId);
    expect(kept).toHaveLength(1);
  });

  it("#429 C5: a stopped run's search leaves no candidate, and its choice is refused — nothing kept", async () => {
    const { call, search, lists, scope, tokens } = setup();
    const ids = await search();
    tokens.revokeRun(scope.runId);
    // Called again with a token of the stopped run (`call` issues one): the run stays stopped.
    expect(await call({ show: ids })).toEqual({ isError: true, out: { error: "skill_not_allowed" } });
    expect((await call({ query: "서울역 근처 카페" })).out).toEqual({ count: 0, places: [] });
    expect(lists.take(scope.runId)).toEqual([]);
  });

  it("at most 6 searches per answer, then skill_quota — choosing is not counted; another answer starts over (C10, #429 C9)", async () => {
    const { call, search, scope, calls } = setup();
    expect(PLACE_LIMITS.searches).toBe(6);
    let ids: string[] = [];
    for (let i = 0; i < PLACE_LIMITS.searches; i++) ids = await search();
    expect(await call({ query: "서울역 근처 카페" })).toEqual({
      isError: true,
      out: { error: "skill_quota" },
    });
    expect((await call({ show: [ids[0]!] })).isError).toBe(false);
    expect(calls).toHaveLength(6);
    expect((await call({ query: "서울역" }, { ...scope, runId: crypto.randomUUID() })).isError).toBe(false);
  });

  it("C9 through MCP: blank, control, format, shell and dash words, and too long after folding are skill_bad_input — never run", async () => {
    const { call, calls, scope } = setup();
    for (const query of [
      "",
      " ",
      "\t",
      "서울역\t카페",
      "서울역\n카페",
      "카페\u0007",
      "카페\u200b",
      "카페\u202e역",
      "가".repeat(101),
      `${"가".repeat(60)}${" ".repeat(500)}${"나".repeat(41)}`,
      "카페; 서울역",
      "카페 | 역",
      "-서울역",
    ]) {
      const r = await call({ query }, { ...scope, runId: crypto.randomUUID() });
      expect(r, JSON.stringify(query).slice(0, 40)).toEqual({
        isError: true,
        out: { error: "skill_bad_input" },
      });
    }
    expect(calls).toEqual([]);
  });

  it("C9 through MCP: long words that fold to 1–100 characters run, folded — whatever their length before folding", async () => {
    const { call, calls, scope } = setup();
    const r = await call({ query: `  서울역${" ".repeat(400)}근처   카페  ` });
    expect(r.isError).toBe(false);
    const edge = await call(
      { query: `${"가".repeat(60)}${" ".repeat(500)}${"나".repeat(39)}` },
      { ...scope, runId: crypto.randomUUID() },
    );
    expect(edge.isError).toBe(false);
    // No length before folding (the approved rule is the folded words'): 20,000 spaces and two words run.
    const wide = await call(
      { query: `서울역${" ".repeat(20_000)}카페` },
      { ...scope, runId: crypto.randomUUID() },
    );
    expect(wide.isError).toBe(false);
    // The skill gets the input as given; its argument (`--query=`) is the folded words.
    expect(calls).toHaveLength(3);
    expect(MAP_PLACES_SKILL.args(calls[0]!)).toContain("--query=서울역 근처 카페");
    expect(MAP_PLACES_SKILL.args(calls[1]!)).toContain(`--query=${"가".repeat(60)} ${"나".repeat(39)}`);
    expect(MAP_PLACES_SKILL.args(calls[2]!)).toContain("--query=서울역 카페");
  });

  it("C9 / C15 round 2: only the places that are shown decide — a masked coordinate in a nameless or sixth place masks nothing", () => {
    const place = (name: string, lat: unknown = 37.55, lng: unknown = 126.97) => ({
      name,
      address: "주소",
      lat,
      lng,
    });
    // A place with neither a name nor an address is never shown: its masked coordinate changes nothing.
    const nameless = placeListOf({
      ok: true,
      places: [place("가"), { name: "", address: "", roadAddress: "", lat: REDACTED, lng: 126.97 }],
    });
    expect(nameless.kind).toBe("places");
    if (nameless.kind === "places") expect(nameless.places.map((p) => p.name)).toEqual(["가"]);
    // Nor does one after the fifth shown place.
    const sixth = placeListOf({
      ok: true,
      places: [place("1"), place("2"), place("3"), place("4"), place("5"), place("6", REDACTED)],
    });
    expect(sixth.kind).toBe("places");
    if (sixth.kind === "places") expect(sixth.places).toHaveLength(5);
    // The fifth shown place counts — even after a nameless one was dropped before it.
    expect(
      placeListOf({
        ok: true,
        places: [
          { name: "", address: "" },
          place("1"),
          place("2"),
          place("3"),
          place("4"),
          place("5", 37.5, SKILL_REDACTED),
        ],
      }),
    ).toEqual({ kind: "masked" });
  });

  it("C7: every failure is logged as a failure by its code alone, and counted in the admin's failure list", async () => {
    const { call, scope, logs, errors } = setup();
    const cases = [
      ["실패 401", "place_auth"],
      ["실패 429", "place_quota"],
      ["실패 시간 초과", "place_unavailable"],
      ["실패 형식", "place_bad_response"],
      ["실패 키 없음", "skill_unconfigured"],
    ] as const;
    for (const [words] of cases) await call({ query: words }, { ...scope, runId: crypto.randomUUID() });
    await call({ query: "서울역 근처 카페" }, { ...scope, runId: crypto.randomUUID() });
    const finished = logs.filter((l) => l.event === "skill.finished");
    expect(finished.map((l) => [l.level, l.fields.status, l.fields.skillCode])).toEqual([
      ...cases.map(([, code]) => ["warn", "error", code]),
      ["info", "ok", undefined],
    ]);
    // Only who, which tool, how long and the code: no search words, no provider message, no place.
    for (const l of finished)
      expect(Object.keys(l.fields).sort()).toEqual(
        [
          "conversationId",
          "durationMs",
          "runId",
          "status",
          "tool",
          "userId",
          ...(l.fields.skillCode ? ["skillCode"] : []),
        ].sort(),
      );
    expect(JSON.stringify(logs)).not.toMatch(/실패|합성|서울역|카페/);
    // The admin's "스킬 실행 실패": by tool and code, one each; the success is not there.
    expect(
      errors
        .skillFailures()
        .map((f) => [f.tool, f.code, f.count])
        .sort(),
    ).toEqual(cases.map(([, code]) => [SKILL, code, 1]).sort());
  });

  it("C15: a mask where a coordinate was — the list is the mask; the runner's own mask is shown as the registry's", async () => {
    const masked = (lat: unknown, lng: unknown) =>
      placeListOf({
        ok: true,
        places: [
          { name: "가", address: "주소", lat: 37.55, lng: 126.97 },
          { name: "나", address: "주소", lat, lng },
        ],
      });
    expect(masked(REDACTED, 126.97)).toEqual({ kind: "masked" });
    expect(masked(37.55, `${SKILL_REDACTED}`)).toEqual({ kind: "masked" });
    expect(masked("1.5", 126.97).kind).toBe("places");
    // Text: one marker on screen, and no link from masked words — whichever mask it was.
    const list = placeListOf({
      ok: true,
      places: [
        { name: `합성 ${SKILL_REDACTED} 가게`, address: "서울특별시 중구 합성동 1-1" },
        { name: "합성 서점", address: `서울 ${REDACTED} 2-2` },
        { name: `합성 ${SKILL_REDACTED}`, address: "주소", lat: 37.5547, lng: 126.9707 },
      ],
    });
    if (list.kind !== "places") throw new Error(list.kind);
    expect(list.places.map((p) => p.name)).toEqual([
      `합성 ${REDACTED} 가게`,
      "합성 서점",
      `합성 ${REDACTED}`,
    ]);
    expect(list.places.map((p) => placeMapUrl(p))).toEqual([
      null,
      null,
      "https://www.google.com/maps/search/?api=1&query=37.5547000%2C126.9707000",
    ]);
    for (const mark of [REDACTED, SKILL_REDACTED])
      expect(
        isPlaceMapUrl(
          `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: `가 ${mark}` })}`,
        ),
      ).toBe(false);
  });

  it("C15 at the service: a masked coordinate keeps nothing and gives no id; the model is told the places could not be shown", async () => {
    const { call, lists, scope } = setup({
      output: () => ({ ok: true, places: [{ name: "가", address: "주소", lat: REDACTED, lng: 126.97 }] }),
    });
    const r = await call({ query: "서울역" });
    expect(r).toEqual({ isError: false, out: { count: 0, places: [], shown: PLACES_HIDDEN } });
    expect(lists.take(scope.runId)).toEqual([]);
  });

  it("#429 C1: places of two searches, in the order chosen; the time is the earliest of their searches", async () => {
    let minute = 0;
    const { call, search, lists, scope } = setup({
      now: () => new Date(Date.UTC(2026, 11, 19, 1, minute)),
    });
    await search("좌표 없는 장소"); // 10:00 — none of these is chosen
    minute = 5;
    const first = await search();
    minute = 9;
    const second = await search("다른 동네");
    const r = await call({ show: [second[0]!, first[1]!] });
    expect(r.out).toMatchObject({
      count: 2,
      places: [
        { n: 1, id: second[0] },
        { n: 2, id: first[1] },
      ],
    });
    const kept = lists.take(scope.runId);
    expect(kept.map((l) => [l.asOf, l.places.map((p) => p.name)])).toEqual([
      ["2026-12-19 10:05 KST", ["합성 다른 동네 찻집", "합성 서점"]],
    ]);
  });

  it("#429 C1: one place chosen by its ids of two searches — once, its time the earlier search's, in either order", async () => {
    for (const laterFirst of [true, false]) {
      let minute = 0;
      const { call, search, lists, scope } = setup({
        now: () => new Date(Date.UTC(2026, 11, 19, 1, minute)),
      });
      const early = await search();
      minute = 5;
      const late = await search();
      const show = laterFirst ? [late[0]!, early[0]!] : [early[0]!, late[0]!];
      expect((await call({ show })).out.places).toEqual([{ n: 1, id: show[0] }]);
      expect(lists.take(scope.runId).map((l) => [l.asOf, l.places.length])).toEqual([
        ["2026-12-19 10:00 KST", 1],
      ]);
    }
  });

  it.each([RUNS_MAX - 1, RUNS_MAX])(
    "#429 C4: %i other answers searched since — a later search and choice are answered with the first choice, one list",
    async (others) => {
      const { call, search, lists, scope } = setup();
      const ids = await search();
      await call({ show: [ids[1]!] });
      const chosen = [{ n: 1, id: ids[1] }];
      for (let i = 0; i < others; i++) lists.found(`other-${i}`, "t", [FIXTURE_AT]);
      expect(lists.size).toBe(RUNS_MAX);
      const again = await call({ query: "다른 동네" });
      expect(again.out).toMatchObject({ count: 2, chosen, shown: PLACES_FIXED });
      const other = (again.out.places as { id: string }[])[0]!.id;
      expect((await call({ show: [other] })).out).toMatchObject({ places: chosen, shown: PLACES_FIXED });
      expect(lists.take(scope.runId).map((l) => l.places.map((p) => p.name))).toEqual([["합성 서점"]]);
    },
  );

  it("#429 C2: no room for one more answer — its search is refused by a code and it has no list, until another answer ends", async () => {
    const { call, search, lists, scope } = setup();
    for (let i = 0; i < RUNS_MAX; i++) lists.found(`other-${i}`, "t", [FIXTURE_AT]);
    expect(await call({ query: "서울역" })).toEqual({ isError: true, out: { error: "skill_busy" } });
    expect(await call({ show: ["000001-1"] })).toEqual(refused);
    expect(lists.take(scope.runId)).toEqual([]);
    expect(lists.size).toBe(RUNS_MAX);
    lists.release("other-0");
    const [id] = await search();
    expect((await call({ show: [id!] })).isError).toBe(false);
    expect(lists.take(scope.runId)).toHaveLength(1);
  });

  it("#429 C5: stopped during its search, then 2,000 other runs stopped — the late result leaves no record", async () => {
    let stop = () => {};
    const { call, tokens, lists, scope } = setup({ before: async () => stop() });
    stop = () => {
      tokens.revokeRun(scope.runId);
      for (let i = 0; i < 2000; i++) tokens.revokeRun(`other-${i}`);
    };
    await call({ query: "서울역" });
    expect(tokens.wasRevoked(scope.runId)).toBe(false); // forgotten: only the missing token tells
    expect(lists.size).toBe(0);
  });

  it("#429: a connection test's run keeps no places once it is over (no run manager ends it)", async () => {
    const { svc, search, lists, scope } = setup();
    const watch = svc.watch(scope.runId);
    await search();
    expect(lists.size).toBe(1);
    watch.stop();
    expect(lists.size).toBe(0);
  });

  it("#429 C1: the same place twice — the same name and shown address, the road's or else the lot's — is shown once, where it was first", async () => {
    const at = (o: Record<string, unknown>) => ({ name: "합성 찻집", lat: 37.55, lng: 126.97, ...o });
    const { call, search, lists, scope } = setup({
      output: (q) => ({
        ok: true,
        places:
          q === "하나"
            ? [
                at({ address: "합성동 1", roadAddress: "합성대로 1" }),
                at({ address: "합성동 2", roadAddress: "" }),
                at({ address: "합성동 1", roadAddress: "합성대로 9" }),
              ]
            : [
                at({ address: "합성동 77", roadAddress: "합성대로 1" }), // the first's road address
                at({ address: "합성동 2", roadAddress: "" }), // the second's lot address
                at({ name: "합성 다른 찻집", address: "합성동 1", roadAddress: "합성대로 1" }),
              ],
      }),
    });
    const [a, b] = [await search("하나"), await search("둘")];
    const r = await call({ show: [b[2]!, a[0]!, b[0]!, a[1]!, a[2]!] });
    expect(r.out.places).toEqual([b[2], a[0], a[1], a[2]].map((id, i) => ({ n: i + 1, id })));
    const [list] = lists.take(scope.runId);
    expect(list!.places.map((p) => [p.name, p.roadAddress || p.address])).toEqual([
      ["합성 다른 찻집", "합성대로 1"],
      ["합성 찻집", "합성대로 1"],
      ["합성 찻집", "합성동 2"],
      ["합성 찻집", "합성대로 9"],
    ]);
    // Another answer: the lot address chosen twice.
    const other = { ...scope, runId: crypto.randomUUID() };
    const [c, d] = [await search("하나", other), await search("둘", other)];
    await call({ show: [c[1]!, d[1]!, c[1]!] }, other);
    expect(lists.take(other.runId)[0]!.places).toHaveLength(1);
  });

  it("#429 C3: a refused choice changes nothing — before a choice (one can still be made) and after one", async () => {
    const { call, search, lists, scope, logs } = setup();
    const other = { ...scope, runId: crypto.randomUUID() };
    const [theirs] = await search("서울역 근처 카페", other);
    const ids = await search();
    const more = await search("다른 동네");
    const bad: [string, Record<string, unknown>][] = [
      ["made up", { show: ["abcdef-1"] }],
      ["another answer's", { show: [theirs] }],
      ["one of them made up", { show: [ids[0], "abcdef-1"] }],
      ["past the candidates", { show: [ids[0]!.replace(/-1$/, "-4")] }],
      ["not to the letter", { show: [ids[0]!.toUpperCase() + " "] }],
      ["a number of the list", { show: ["1"] }],
      ["none", { show: [] }],
      ["six", { show: [...ids, ...more, ids[0]] }],
      ["with search words", { show: [ids[0]], query: "서울역" }],
      ["with blank search words", { show: [ids[0]], query: "" }],
    ];
    // Fields the tool does not have, whatever they say: refused as undefined arguments.
    const undefinedFields = [
      { show: [ids[0]], name: "지어낸 곳" },
      { show: [ids[0]], places: [{ name: "지어낸 곳", address: "주소", lat: 37.5, lng: 126.9 }] },
      { show: [{ id: ids[0], lat: 37.5 }] },
      { show: [ids[0]], url: "https://maps.example/x" },
    ];
    const allRefused = async () => {
      logs.length = 0;
      for (const [what, args] of bad) expect(await call(args), what).toEqual(refused);
      for (const args of undefinedFields) expect((await call(args)).isError, JSON.stringify(args)).toBe(true);
      // Logged: the server's own refusals. The schema's never reach it (ops §58.3).
      expect(logs.map((l) => [l.event, l.fields.skillCode])).toEqual(
        bad.map(() => ["skill.finished", "skill_bad_input"]),
      );
      expect(lists.take(scope.runId)).toEqual([]);
    };
    await allRefused();
    expect(lists.chosen(scope.runId)).toBeUndefined();
    // Chosen rightly after the refusals: shown.
    expect((await call({ show: [ids[1]!] })).out).toMatchObject({ count: 1, shown: PLACES_SHOWN });
    expect(lists.take(scope.runId).map((l) => l.places.map((p) => p.name))).toEqual([["합성 서점"]]);
    await allRefused();
    expect(lists.chosen(scope.runId)).toEqual([{ n: 1, id: ids[1] }]);
  });

  it("#429 C4: a second choice and later searches (found, none, a hidden coordinate) answer with the first choice; a failure only with its code", async () => {
    const { call, search, lists, scope } = setup({
      output: (q) =>
        q === "가려진 곳"
          ? { ok: true, places: [{ name: "가", address: "주소", lat: REDACTED, lng: 126.97 }] }
          : fixturePlaceOutput(q),
    });
    const ids = await search();
    await call({ show: [ids[2]!, ids[0]!] });
    const chosen = [
      { n: 1, id: ids[2] },
      { n: 2, id: ids[0] },
    ];
    const steps = async () => {
      expect(await call({ show: [ids[1]!] })).toEqual({
        isError: false,
        out: { count: 2, places: chosen, shown: PLACES_FIXED },
      });
      const again = await call({ query: "다른 동네" });
      expect(again.out).toMatchObject({ count: 2, chosen, shown: PLACES_FIXED });
      expect(await call({ show: [(again.out.places as { id: string }[])[0]!.id] })).toMatchObject({
        out: { places: chosen, shown: PLACES_FIXED },
      });
    };
    // Not in the answer yet (the choice waits to be taken), then in it.
    await steps();
    const kept = lists.take(scope.runId);
    expect(kept.map((l) => l.places.map((p) => p.name))).toEqual([["합성 빵집", "합성 카페 역앞점"]]);
    await steps();
    expect((await call({ query: "없는 장소" })).out).toEqual({
      count: 0,
      places: [],
      chosen,
      shown: PLACES_FIXED,
    });
    expect((await call({ query: "가려진 곳" })).out).toEqual({
      count: 0,
      places: [],
      chosen,
      shown: `${PLACES_HIDDEN} ${PLACES_FIXED}`,
    });
    expect(await call({ query: "실패 429" })).toEqual({ isError: true, out: { error: "place_quota" } });
    expect(lists.take(scope.runId)).toEqual([]);
  });

  it("#429 C6: a choice after the search is refused once the switch or the user's permission is off — nothing kept", async () => {
    const switches = new SkillSwitches();
    const { call, search, lists, scope, users, adult } = setup({ switches });
    const ids = await search();
    switches.set("map-places-skill", false);
    expect((await call({ show: ids })).isError).toBe(true);
    switches.set("map-places-skill", true);
    users.setSkills(adult.id, ["search-google"]);
    expect((await call({ show: ids })).isError).toBe(true);
    expect(lists.take(scope.runId)).toEqual([]);
    users.setSkills(adult.id, "all");
    expect((await call({ show: ids })).isError).toBe(false);
    expect(lists.take(scope.runId)).toHaveLength(1);
  });

  it("C10 calls: allowed for an adult, a youth account and a schedule that picked it; refused otherwise — never run", async () => {
    const { tokens, svc, adult, teen, listed, calls, c } = setup();
    const callAs = async (userId: string, skills?: string[]) => {
      const { url } = await svc.endpoint();
      const scope = {
        userId,
        conversationId: c.id,
        runId: crypto.randomUUID(),
        ...(skills ? { skills } : {}),
      };
      const r = await callOurTool(url, tokens.issue(scope), SKILL, { query: "서울역 근처 카페" });
      return r.isError;
    };
    expect(await callAs(adult.id)).toBe(false);
    expect(await callAs(teen.id)).toBe(false);
    expect(await callAs(adult.id, ["map-places-skill"])).toBe(false);
    expect(calls).toHaveLength(3);
    expect(await callAs(listed.id)).toBe(true);
    expect(await callAs(adult.id, ["search-google"])).toBe(true);
    expect(calls).toHaveLength(3);
    const off = new SkillSwitches();
    off.set("map-places-skill", false);
    const switched = setup({ switches: off });
    const { url } = await switched.svc.endpoint();
    const r = await callOurTool(
      url,
      switched.tokens.issue({
        userId: switched.adult.id,
        conversationId: switched.c.id,
        runId: crypto.randomUUID(),
      }),
      SKILL,
      { query: "서울역" },
    );
    expect(r.isError).toBe(true);
    expect(switched.calls).toEqual([]);
  });

  it("who gets it (C10): an adult and a youth account under 'all'; not a list without it, not when switched off", () => {
    const { svc, adult, teen, listed } = setup();
    expect(svc.toolNamesFor(adult.id)).toContain(SKILL);
    expect(svc.toolNamesFor(teen.id)).toContain(SKILL);
    expect(svc.toolNamesFor(listed.id)).not.toContain(SKILL);
    // A scheduled run: only when its schedule picked it.
    expect(svc.toolNamesFor(adult.id, ["search-google"])).not.toContain(SKILL);
    expect(svc.toolNamesFor(adult.id, ["map-places-skill"])).toContain(SKILL);
    const off = new SkillSwitches();
    off.set("map-places-skill", false);
    const switched = setup({ switches: off });
    expect(switched.svc.toolNamesFor(switched.adult.id)).not.toContain(SKILL);
  });

  it("the tool description says when, how many, whose values and what to say on failure (G2)", () => {
    expect(MAP_PLACES_SKILL.description).toBe(MAP_PLACES_DESCRIPTION);
    expect(MAP_PLACES_DESCRIPTION).toMatch(/Use it when .* not for routes/);
    expect(MAP_PLACES_DESCRIPTION).toContain("At most 6 searches per answer");
    expect(MAP_PLACES_DESCRIPTION).toMatch(/do not write their coordinates or links/);
    expect(MAP_PLACES_DESCRIPTION).toMatch(/If the search fails or finds nothing, say so briefly/);
  });

  it("#429 C9: the description and a search's result say it: candidates not shown yet, chosen once before the answer, in its order, and what is not on the map", () => {
    for (const text of [MAP_PLACES_DESCRIPTION, PLACES_FOUND]) {
      expect(text).toMatch(/candidates: the user does not see them/);
      expect(text).toMatch(
        /When you are done searching and before you write the answer, call this tool once/,
      );
      expect(text).toMatch(/the ids of the places you recommend, in the order the answer will mention them/);
      expect(text).toContain("(all that fit when the list itself is the answer)");
      expect(text).toMatch(/the searches did not find, say in the answer that it is not on the map/);
      expect(text).toMatch(/not write (?:their )?coordinates or links/);
    }
    // After a choice: said as chosen, which is true before the list is stored too.
    expect(PLACES_FIXED).toMatch(/already chosen and cannot be changed/);
  });
});

describe("the FakeRuntime's scripted place search (#362 plan review)", () => {
  it("is the real definition without a process: no files, hosts or secrets; the scenes are synthetic", async () => {
    const { skill, run } = fixturePlacesSkill();
    expect(skill.name).toBe(MAP_PLACES_SKILL.name);
    expect(skill.description).toBe(MAP_PLACES_SKILL.description);
    expect([skill.kind, skill.files, skill.hosts, skill.secrets]).toEqual(["node", [], [], []]);
    expect(skill.placeList).toBe(MAP_PLACES_SKILL.placeList);
    const r = await run(skill, { query: "서울역  근처" }, { userId: "u", conversationId: "c", runId: "r" });
    expect(r).toEqual({
      ok: true,
      output: expect.objectContaining({ ok: true, count: FIXTURE_PLACES.length }),
    });
  });
  it("a run that is not the place search keeps its own runner", async () => {
    const seen: string[] = [];
    const base: SkillRunner = async (s) => {
      seen.push(s.name);
      return { ok: true, output: { ok: true } };
    };
    const { skill, run } = fixturePlacesSkill();
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const u = users.create({ email: "a@example.com", name: "어른", role: "member", passwordHash: "x" });
    const c = new ConversationStore(db).create(u.id);
    const tokens = new McpTokens();
    const svc = new McpService(tokens, users, {
      skills: [SELFTEST_SKILL, skill],
      runSkill: base,
      fixtureSkills: { names: new Set([skill.name]), run },
    });
    try {
      const { url } = await svc.endpoint();
      const scope = { userId: u.id, conversationId: c.id, runId: crypto.randomUUID() };
      await callOurTool(url, tokens.issue(scope), "skill_selftest", { text: "x" });
      const r = await callOurTool(url, tokens.issue(scope), SKILL, { query: "서울역" });
      expect(r.isError).toBe(false);
      expect(seen).toEqual(["selftest"]);
    } finally {
      await svc.close();
    }
  });
});

describe("PlaceLists (#362 C16, #429)", () => {
  const at = (name: string) => ({ name, category: "", address: name, roadAddress: "", lat: null, lng: null });

  it("#429 C3: a random part this run used already is made again; an id of another run is no candidate", () => {
    const tags = ["aaaaaa", "aaaaaa", "aaaaaa", "bbbbbb", "aaaaaa"];
    const l = new PlaceLists(() => tags.shift()!);
    const one = l.found("r1", "t1", [at("a")])!;
    const two = l.found("r1", "t2", [at("b"), at("c")])!;
    expect([...one, ...two].map((f) => f.id)).toEqual(["aaaaaa-1", "bbbbbb-1", "bbbbbb-2"]);
    expect(l.choose("r2", ["aaaaaa-1"])).toBeUndefined();
    // The same letters in another run are that run's own place.
    l.found("r2", "t3", [at("d")]);
    expect(l.choose("r2", ["bbbbbb-1"])).toBeUndefined();
    l.choose("r2", ["aaaaaa-1"]);
    expect(l.take("r2").map((x) => x.places.map((p) => p.name))).toEqual([["d"]]);
  });

  it("#429: a run's candidates and its choice go when it ends", () => {
    const l = new PlaceLists();
    const [a] = l.found("r1", "t1", [at("a")])!;
    expect(l.choose("r1", [a!.id])).toEqual({ again: false, places: [{ n: 1, id: a!.id }] });
    expect(l.take("r1")).toHaveLength(1);
    // Taken by the answer: the choice is still known.
    expect(l.choose("r1", [a!.id])).toEqual({ again: true, places: [{ n: 1, id: a!.id }] });
    expect(l.take("r1")).toEqual([]);
    l.release("r1");
    expect([l.choose("r1", [a!.id]), l.chosen("r1"), l.size]).toEqual([undefined, undefined, 0]);
  });

  it("#429: full, a run it holds goes on — chosen or not — and a new one is kept only after an end", () => {
    const l = new PlaceLists();
    const [a] = l.found("chosen", "t1", [at("a")])!;
    l.choose("chosen", [a!.id]);
    const [b] = l.found("searched", "t1", [at("b")])!;
    for (let i = 2; i < RUNS_MAX; i++) expect(l.found(`r${i}`, "t1", [at("x")]), String(i)).toBeDefined();
    expect(l.found("new", "t2", [at("c")])).toBeUndefined();
    expect([l.size, l.chosen("new"), l.take("new")]).toEqual([RUNS_MAX, undefined, []]);
    expect(l.chosen("chosen")).toEqual([{ n: 1, id: a!.id }]);
    expect(l.found("chosen", "t2", [at("d")])).toHaveLength(1);
    expect(l.choose("searched", [b!.id])?.again).toBe(false);
    l.release("r2");
    expect(l.found("new", "t2", [at("c")])).toHaveLength(1);
  });

  it("each list once, in order; a run's lists go when it ends", () => {
    const l = new PlaceLists();
    const p = [{ name: "a", category: "", address: "", roadAddress: "", lat: null, lng: null }];
    l.record("r1", { asOf: "t1", places: p });
    l.record("r1", { asOf: "t2", places: p });
    expect(l.take("r1").map((x) => x.asOf)).toEqual(["t1", "t2"]);
    expect(l.take("r1")).toEqual([]);
    l.record("r1", { asOf: "t3", places: p });
    l.release("r1");
    expect(l.take("r1")).toEqual([]);
    expect(l.size).toBe(0);
  });
});
