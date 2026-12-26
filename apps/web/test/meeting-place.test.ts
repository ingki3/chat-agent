import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { CreateMeetingRequest, MEETING_PLACE_TEXT } from "@agentlee/shared";
import { meetingsApi } from "../src/api.js";
import { MEETINGS_KEY, MeetingStart } from "../src/meeting/Meeting.js";

/** #465: where the meeting is held — the start screen's choice, and what the request carries of it. */
afterEach(() => vi.unstubAllGlobals());

it("the start screen: 회의 환경 between 소리 출처 and 언어, 보통 chosen, what it does under it", () => {
  const client = new QueryClient();
  client.setQueryData(MEETINGS_KEY, {
    enabled: true,
    reason: null,
    pieceSeconds: 30,
    maxSeconds: 7200,
    open: null,
  });
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(MeetingStart, { settings: async () => undefined }),
      ),
    ),
  );
  expect([...html.matchAll(/<legend[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual([
    "소리 출처",
    "회의 환경",
    "언어",
  ]);
  expect(html).toContain(
    '<option value="usual" selected="">보통</option><option value="loud_room">에어컨 소리가 큰 방</option>',
  );
  expect(html).toContain(`data-testid="meeting-place-help">${MEETING_PLACE_TEXT.usual.help}</p>`);
  expect(MEETING_PLACE_TEXT).toEqual({
    usual: { label: "보통", help: "대부분의 회의에 맞아요. 주변 소리보다 또렷한 목소리를 받아써요." },
    loud_room: {
      label: "에어컨 소리가 큰 방",
      help: "소음에 묻힌 목소리까지 받아써요. 하지 않은 말이 적힐 수 있으니 카페나 식당에서는 쓰지 마세요.",
    },
  });
});

it("the request: the place only when it is `loud_room`; without it the request is what it always was", async () => {
  const bodies: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
    }),
  );
  for (const langs of [
    { sourceLang: "ko", targetLang: null, place: "usual" },
    {},
    { sourceLang: "en", place: "loud_room" },
  ] as const)
    await meetingsApi.create(undefined, langs).catch(() => undefined);
  expect(bodies).toEqual([{}, {}, { sourceLang: "en", place: "loud_room" }]);
  for (const b of bodies) expect(CreateMeetingRequest.safeParse(b).success).toBe(true);
});
