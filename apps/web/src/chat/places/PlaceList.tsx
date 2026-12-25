import { useEffect, useRef, useState } from "react";
import {
  isPlaceMapUrl,
  MAP_FRAME_PATH,
  MAP_TIMEOUT_MS,
  placePins,
  type PlaceMap as PlaceMapField,
  type PublicPart,
} from "@agentlee/shared";
import {
  frameState,
  interactMessage,
  nextMapState,
  placesMessage,
  touchScreen,
  type MapState,
} from "./map-host.js";
import "./places.css";

type TablePart = Extract<PublicPart, { type: "table" }>;
export type PlaceListPart = TablePart & { map: PlaceMapField };

/** The note in the map's place when it could not be drawn (#362 C4): the list and its links are still there. */
export const MAP_FAILED_TEXT = "지도를 불러오지 못했어요. 목록의 링크로 열 수 있어요.";
/** The touch screen's switch (#362 C3): the map takes a finger only after it, so the conversation scrolls. */
export const MAP_MOVE_TEXT = "지도 움직이기";

const cell = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/**
 * A place list (#362; docs/decisions/answer-components.md entry `map`): the server's checked places by number — name,
 * category, address, and '지도에서 보기' (the server's Google Maps link, the only kind shown as a link) — and above
 * them, where any place has coordinates, the numbered pins on a Naver map in its own frame. The list never depends
 * on the map.
 */
export function PlaceList({ part }: { part: PlaceListPart }) {
  const pins = placePins(part.map);
  return (
    <section className="places" aria-label="장소 목록" data-testid="place-list">
      {pins.length > 0 && <PlaceMap pins={pins} />}
      <ol className="place-rows">
        {part.rows.map((row, i) => {
          const n = typeof row.n === "number" ? row.n : i + 1;
          const name = cell(row.name);
          const url = part.map.places[i]?.url;
          return (
            <li key={i} data-testid="place-row">
              <span className="place-n" aria-hidden="true">
                {n}
              </span>
              <div className="place-body">
                <div className="place-name">{name || `${n}번 장소`}</div>
                {cell(row.category) && <div className="small muted">{cell(row.category)}</div>}
                {cell(row.address) && <div className="small">{cell(row.address)}</div>}
              </div>
              {isPlaceMapUrl(url) && (
                <a
                  className="place-link small"
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${name || `${n}번 장소`} 지도에서 보기`}
                  data-testid="place-link"
                >
                  지도에서 보기
                </a>
              )}
            </li>
          );
        })}
      </ol>
      {(part.source || part.asOf) && (
        <div className="small muted caption">
          {part.source && <>출처: {part.source}</>}
          {part.source && part.asOf && " · "}
          {part.asOf && <>기준: {part.asOf}</>}
        </div>
      )}
    </section>
  );
}

/**
 * The map of a list: made when its box first comes on screen (one load, C2), given `MAP_TIMEOUT_MS` from then (C4),
 * taken down when it fails, gone when the server has no map key (`unavailable`). Only the pins go to it.
 */
function PlaceMap({ pins }: { pins: { n: number; lat: number; lng: number }[] }) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<MapState>("idle");
  const [moving, setMoving] = useState(false);
  const [touch] = useState(touchScreen);
  const sent = useRef(pins);
  useEffect(() => {
    sent.current = pins;
  }, [pins]);
  /** The pins go to the frame once: a frame that loads its page again gets nothing more (C2 — one map load). */
  const posted = useRef(false);
  const live = state === "loading" || state === "loaded";

  // First on screen: the frame is made — once. (Every browser the app supports has IntersectionObserver; without it
  // the box stays as it is and the list's links stand alone.)
  useEffect(() => {
    if (state !== "idle" || !box.current || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      setState("loading");
    });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [state]);

  // The frame made: listen first, then point it at its page. Listened to while it loads or shows the map; once it has
  // failed (or there is no map) it is gone and nothing it says is read any more (C4 (f)).
  useEffect(() => {
    if (!live) return;
    const iframe = frame.current;
    if (!iframe) return;
    const listen = (e: MessageEvent) => {
      const got = frameState(e, iframe.contentWindow);
      if (!got) return;
      if (got === "ready" && !posted.current) {
        posted.current = true;
        iframe.contentWindow?.postMessage(placesMessage(sent.current, !touch), "*");
      }
      setState((s) => nextMapState(s, got));
    };
    window.addEventListener("message", listen);
    iframe.src = MAP_FRAME_PATH;
    return () => window.removeEventListener("message", listen);
  }, [live, touch]);

  // The time (C4): from the moment the frame is made, until it has drawn — the app's clock, not the frame's.
  useEffect(() => {
    if (state !== "loading") return;
    const timer = setTimeout(() => setState((s) => nextMapState(s, "timeout")), MAP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [state]);

  if (state === "unavailable") return null;
  if (state === "failed")
    return (
      <p className="notice warn small place-map-failed" role="status" data-testid="place-map-failed">
        {MAP_FAILED_TEXT}
      </p>
    );
  const toggle = () => {
    const on = !moving;
    setMoving(on);
    frame.current?.contentWindow?.postMessage(interactMessage(on), "*");
  };
  return (
    <div className="place-map" ref={box} data-testid="place-map" data-state={state}>
      {state !== "idle" && (
        <iframe
          ref={frame}
          sandbox="allow-scripts"
          title={`지도: 장소 ${pins.length}곳`}
          data-testid="place-map-frame"
        />
      )}
      {state !== "loaded" && (
        <div className="place-map-wait small muted" aria-hidden="true">
          지도를 불러오는 중…
        </div>
      )}
      {touch && state === "loaded" && (
        <button
          type="button"
          className="place-move small"
          aria-pressed={moving}
          onClick={toggle}
          data-testid="place-map-move"
        >
          {MAP_MOVE_TEXT}
        </button>
      )}
    </div>
  );
}
