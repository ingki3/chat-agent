import { describe, expect, it } from "vitest";
import { MAP_MESSAGES } from "@agentlee/shared";
import {
  frameState,
  interactMessage,
  nextMapState,
  placesMessage,
  type MapState,
} from "../src/chat/places/map-host.js";

/**
 * The app's side of the map frame (#362 C4, C8): what it takes from the frame, the map's states with the app's own
 * clock, and what it sends — the pins' numbers and coordinates, nothing else.
 */

const frame = { name: "the map frame" } as unknown as Window;
const msg = (data: unknown, o: { source?: unknown; origin?: string } = {}) => ({
  source: "source" in o ? o.source : frame,
  origin: o.origin ?? "null",
  data,
});

describe("what the app takes from the frame (C8)", () => {
  it("the four states, from that frame's window with the opaque origin only", () => {
    expect(frameState(msg({ type: MAP_MESSAGES.ready }), frame)).toBe("ready");
    expect(frameState(msg({ type: MAP_MESSAGES.loaded }), frame)).toBe("loaded");
    expect(frameState(msg({ type: MAP_MESSAGES.failed }), frame)).toBe("failed");
    expect(frameState(msg({ type: MAP_MESSAGES.unavailable }), frame)).toBe("unavailable");
  });

  it("ignores another window, another origin, other types and shapes — and a frame that is gone", () => {
    expect(
      frameState(msg({ type: MAP_MESSAGES.loaded }, { source: { other: true } }), frame),
    ).toBeUndefined();
    expect(frameState(msg({ type: MAP_MESSAGES.loaded }, { source: null }), frame)).toBeUndefined();
    expect(
      frameState(msg({ type: MAP_MESSAGES.loaded }, { origin: "http://127.0.0.1:3000" }), frame),
    ).toBeUndefined();
    for (const data of [
      { type: MAP_MESSAGES.places, pins: [] },
      { type: MAP_MESSAGES.interact, on: true },
      { type: "agentlee:map-open", url: "https://example.invalid/" },
      { type: "toString" },
      { type: "__proto__" },
      "agentlee:map-loaded",
      null,
      42,
    ])
      expect(frameState(msg(data), frame), JSON.stringify(data)).toBeUndefined();
    expect(frameState(msg({ type: MAP_MESSAGES.loaded }), null)).toBeUndefined();
  });
});

describe("the map's states (C4)", () => {
  const run = (...got: Parameters<typeof nextMapState>[1][]) =>
    got.reduce<MapState>((s, g) => nextMapState(s, g), "loading");

  it("loading → drawn, failed or absent; `ready` keeps it loading", () => {
    expect(run("ready")).toBe("loading");
    expect(run("ready", "loaded")).toBe("loaded");
    expect(run("ready", "failed")).toBe("failed");
    expect(run("unavailable")).toBe("unavailable");
  });

  it("the app's 10 s run out: failed — and a late success changes nothing (C4 (d)·(f))", () => {
    expect(run("ready", "timeout")).toBe("failed");
    expect(run("ready", "timeout", "loaded")).toBe("failed");
    expect(run("ready", "timeout", "ready", "loaded")).toBe("failed");
  });

  it("a drawn map can still fail (the provider refuses the key late — C4 (c)); nothing else moves it", () => {
    expect(run("ready", "loaded", "failed")).toBe("failed");
    expect(run("ready", "loaded", "timeout")).toBe("loaded");
    expect(run("ready", "loaded", "unavailable")).toBe("loaded");
    expect(run("ready", "loaded", "ready")).toBe("loaded");
  });

  it("before the map is first on screen nothing changes it; gone stays gone", () => {
    expect(nextMapState("idle", "loaded")).toBe("idle");
    expect(nextMapState("idle", "timeout")).toBe("idle");
    expect(nextMapState("unavailable", "loaded")).toBe("unavailable");
    expect(nextMapState("failed", "unavailable")).toBe("failed");
  });
});

describe("what the app sends the frame (C8)", () => {
  it("the pins' numbers and coordinates only — whatever else a pin carries", () => {
    const pins = [
      {
        n: 1,
        lat: 37.5547,
        lng: 126.9707,
        name: "합성 카페",
        address: "서울특별시 중구 예시로 1",
        query: "카페",
      },
    ];
    const m = placesMessage(pins, true);
    expect(m).toEqual({
      type: MAP_MESSAGES.places,
      pins: [{ n: 1, lat: 37.5547, lng: 126.9707 }],
      drag: true,
    });
    expect(JSON.stringify(m)).not.toMatch(/합성|예시로|카페/);
    expect(interactMessage(false)).toEqual({ type: MAP_MESSAGES.interact, on: false });
  });
});
