import { MAP_MESSAGES } from "@agentlee/shared";

/**
 * The app's side of the map frame (#362; the frame is apps/server/src/map-frame.ts). The rules, kept here so they can be
 * tested without a browser:
 * - the frame is made when the list's map box first comes on screen, and only then — one map load per shown list, no
 *   reload while the page stays (C2);
 * - from that moment the app gives it `MAP_TIMEOUT_MS`; a frame that has not drawn by then is taken down and the list's
 *   links stand alone (C4) — whatever it says later is not listened to any more;
 * - the app takes from the frame its four states only, from that frame's own window with the opaque origin (`"null"`);
 *   everything else — another window, another type, the provider's script talking — is ignored (C8).
 */

export type MapState = "idle" | "loading" | "loaded" | "failed" | "unavailable";
export type FrameState = "ready" | "loaded" | "failed" | "unavailable";

/** A map, not an object: a message's `type` never reaches `Object.prototype` (`toString`, `__proto__`). */
const STATES: ReadonlyMap<string, FrameState> = new Map([
  [MAP_MESSAGES.ready, "ready"],
  [MAP_MESSAGES.loaded, "loaded"],
  [MAP_MESSAGES.failed, "failed"],
  [MAP_MESSAGES.unavailable, "unavailable"],
]);

/** The frame's state a message carries, if the app takes it at all. */
export function frameState(
  e: { source: unknown; origin: string; data: unknown },
  frame: Window | null | undefined,
): FrameState | undefined {
  if (!frame || e.source !== frame || e.origin !== "null") return undefined;
  const type = (e.data as { type?: unknown } | null)?.type;
  return typeof type === "string" ? STATES.get(type) : undefined;
}

/**
 * The map after a state of the frame, or the time running out. A loading map takes any; a drawn one can still fail
 * (the provider may say the key was refused after the map was made); a failed or absent one stays so — a late
 * success changes nothing (C4 (f)).
 */
export function nextMapState(state: MapState, got: FrameState | "timeout"): MapState {
  if (state === "loaded") return got === "failed" ? "failed" : state;
  if (state !== "loading") return state;
  if (got === "ready") return "loading";
  return got === "timeout" ? "failed" : got;
}

/** What the app posts the frame: the pins (numbers and coordinates only) and whether the map may be moved now. */
export const placesMessage = (pins: readonly { n: number; lat: number; lng: number }[], drag: boolean) => ({
  type: MAP_MESSAGES.places,
  pins: pins.map((p) => ({ n: p.n, lat: p.lat, lng: p.lng })),
  drag,
});
export const interactMessage = (on: boolean) => ({ type: MAP_MESSAGES.interact, on });

/** A touch screen (no fine pointer): the map is moved only after '지도 움직이기' (#367 S7, 계획 승인 세부 ③). */
export function touchScreen(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;
}
