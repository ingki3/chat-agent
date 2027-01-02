import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import type { PublicPart } from "@agentlee/shared";
import { ArtifactCard } from "../src/artifacts/ArtifactCard.js";
import { artifactKey } from "../src/artifacts/viewer.js";
import { autoShowRef } from "../src/chat/finance-chart.js";
import {
  askedHere,
  hasCard,
  makesMotion,
  MotionPlay,
  playingAfter,
  type Playing,
} from "../src/chat/motion-play.js";
import type { Outbox } from "../src/chat/outbox.js";

/** #758: when a moving picture plays by itself in the conversation, and its card. */
type Part = PublicPart;
const ref = (artifactId: string, version = 1, motion = true): Part => ({
  type: "artifact_ref",
  artifactId,
  version,
  ...(motion ? { motion: true } : {}),
});
const ended = (...parts: Part[]) => ({ status: "complete" as const, parts });
type Ended = Parameters<typeof playingAfter>[0];
const after = (o: Partial<Ended>) => {
  const p = playingAfter({
    asked: new Set(["r1"]),
    runId: "r1",
    open: null,
    still: false,
    message: ended(ref("a")),
    ...o,
  });
  return p && `${p.artifactId}@${p.version}`;
};

it("an answer asked for on this screen plays its picture, while no frame is up", () => {
  expect(after({})).toBe("a@1");
  // The screen was left and come back to (or another tab, a schedule): this screen asked for nothing.
  expect(after({ asked: new Set() })).toBeNull();
  expect(after({ asked: new Set(["r0"]) })).toBeNull();
  expect(after({ runId: null })).toBeNull();
  expect(after({ still: true })).toBeNull();
  expect(after({ message: undefined })).toBeNull();
  // A frame is up — playing, paused or over alike: it stays.
  expect(after({ open: { artifactId: "b", version: 1 } })).toBe("b@1");
  for (const status of ["stopped", "error", "streaming"] as const)
    expect(after({ message: { ...ended(ref("a")), status } })).toBeNull();
});

it("several pictures: the last one; the same one changed: by itself only when its frame was not up", () => {
  expect(after({ message: ended(ref("a"), ref("b"), ref("page", 1, false)) })).toBe("b@1");
  expect(after({ message: ended(ref("page", 1, false)) })).toBeNull();
  const changed = ended(ref("a", 2));
  expect(after({ message: changed })).toBe("a@2");
  expect(after({ message: changed, open: { artifactId: "a", version: 1 } })).toBe("a@1");
  expect(after({ message: changed, open: { artifactId: "a", version: 1, over: true } })).toBe("a@1");
  // Its card is there with a newer version on it, and gone with its answer.
  const open = { artifactId: "a", version: 1 };
  expect([hasCard(open, changed.parts), hasCard(open, [ref("b", 3)])]).toEqual([true, false]);
  expect(hasCard({ artifactId: "a", version: 2 }, [ref("a", 1)])).toBe(false);
});

it("what was asked for here: runs started, words sent, a new chat's first — not what waited here before", () => {
  const entry = (key: string, state: string, target = "c") => ({ key, state, target });
  const outbox = {
    runOf: new Map([
      ["new", "r-new"],
      ["held", "r-held"],
      ["sending", "r-sending"],
    ]),
    snapshot: () => [entry("held", "held"), entry("sending", "sending"), entry("other", "sending", "d")],
  } as unknown as Outbox;
  const back = askedHere(outbox, "c", false);
  back.started("r-edit");
  for (const key of ["new", "held", "lost"]) back.sent(key);
  const has = (a: typeof back) => ["r-edit", "r-new", "r-held", "r-sending", "r-else"].map((r) => a.has(r));
  expect(has(back)).toEqual([true, true, false, false, false]);
  expect(has(askedHere(outbox, "c", true))).toEqual([false, false, true, true, false]);
});

it("an answer that read the guide and has made no picture yet is making one", () => {
  const guide: Part = { type: "tool_call", id: "1", name: "mcp__agentlee__motion_guide", input: {} };
  expect(makesMotion([guide])).toBe(true);
  expect(makesMotion([guide, ref("page", 1, false)])).toBe(true);
  expect(makesMotion([guide, ref("a")])).toBe(false);
  expect(makesMotion([ref("a")])).toBe(false);
});

it("the chat is not left for a picture, but for another artifact of the same answer", () => {
  expect(autoShowRef([ref("a"), ref("b")])).toBeUndefined();
  expect(autoShowRef([ref("a"), ref("page", 1, false)])).toMatchObject({
    artifactId: "page",
  });
});

describe("its card", () => {
  const info = (version: number, motion?: number) =>
    ({ version, title: "책 읽기", contentHash: `h${version}`, ...(motion ? { motion } : {}) }) as never;
  const card = (
    playing: Playing | null | undefined,
    version: number | (number | undefined)[],
    versions = [info(1, 10), info(2, 10)],
  ) => {
    const qc = new QueryClient();
    const detail = { id: "a", kind: "html", title: "책 읽기", latestVersion: versions.length, versions };
    qc.setQueryData(artifactKey("a"), detail);
    const value = playing === undefined ? null : { playing, play: () => {} };
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          MemoryRouter,
          null,
          createElement(
            MotionPlay.Provider,
            { value },
            [version].flat().map((v, key) => createElement(ArtifactCard, { key, id: "a", version: v })),
          ),
        ),
      ),
    );
    const has = (x: string) => html.includes(x);
    return { rests: has("누르면 재생돼요"), frame: has("<iframe"), html };
  };

  it("rests with its name, length and version, and asks for nothing of the page", () => {
    const { rests, frame, html } = card(null, 2);
    expect([rests, frame]).toEqual([true, false]);
    for (const x of ["책 읽기", "움직이는 그림 · ", "10초 · ", "v2 ", "열기", "🎬"])
      expect(html).toContain(x);
    expect(html).not.toContain("/raw");
  });

  it("the one whose frame is up, in the sandbox of the artifact page", () => {
    const { rests, html } = card({ artifactId: "a", version: 2 }, 2);
    expect(rests).toBe(false);
    expect(html).toContain('src="/a/a/v/2/raw"');
    expect(html).toContain('sandbox="allow-scripts"');
    for (const other of [
      { artifactId: "b", version: 2 },
      { artifactId: "a", version: 1, over: true as const },
    ])
      expect(card(other, 2)).toMatchObject({ rests: true, frame: false });
  });

  it("one beside a card that names no version: only the one of the newest plays", () => {
    const { html } = card({ artifactId: "a", version: 2 }, [undefined, 1, 2]);
    expect(html.match(/<iframe/g)).toHaveLength(1);
    expect(html.match(/data-testid="artifact-card"/g)).toHaveLength(3);
    expect(card(null, [undefined, 2]).html.match(/누르면 재생돼요/g)).toHaveLength(1);
  });

  it("an older version, another page and a shared conversation: the card as it was", () => {
    for (const c of [
      card({ artifactId: "a", version: 1 }, 1),
      card(undefined, 2),
      card({ artifactId: "a", version: 2 }, 2, [info(1, 10), info(2)]),
    ])
      expect(c).toMatchObject({ rests: false, frame: false });
  });
});
