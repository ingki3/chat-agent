import { afterEach, expect, it, vi } from "vitest";
import { CreateMeetingRequest } from "@agentlee/shared";
import { meetingsApi } from "../src/api.js";

/** #465: where the meeting is held — what the request carries of it (the start screen's choice: e2e/meeting.spec.ts). */
afterEach(() => vi.unstubAllGlobals());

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
