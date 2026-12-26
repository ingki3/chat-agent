import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MAP_MESSAGES } from "@agentlee/shared";
import { APP_CSP, buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  FAKE_MAP_SDK,
  FAKE_MAP_SDK_PATH,
  fakeMapHosts,
  MAP_FRAME_PATH,
  mapFrameCsp,
  mapFrameHtml,
  NAVER_MAP_HOSTS,
  NAVER_MAP_KEY_PARAM,
  naverMapScript,
} from "../src/map-frame.js";
import { PRODUCTION_SETTINGS } from "./setup/production-settings.js";

/**
 * 지도 프레임 (#362 C8, C4 (a)·(c)·(f) on the frame's side): the page the app's sandboxed iframe loads — its two
 * policies exactly as decided (Naver's map hosts and nothing else), the headers, where the browser key sits, and its
 * boot script, run here against a stubbed window: what it says to the app, what it takes from it, and when it loads
 * the map script.
 */

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

/** A synthetic browser key — never a real one. */
const SYNTHETIC_ID = "synthetic-ncp-map-id-362";

function fakeWebDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-web-"));
  fs.writeFileSync(
    path.join(dir, "index.html"),
    "<!doctype html><title>Agent Lee</title><div id=root></div>",
  );
  return dir;
}

function logCapture() {
  const raw: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      raw.push(String(chunk));
      cb();
    },
  });
  return { raw, stream };
}

/** One policy as directive → its tokens. */
function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(";").map((d) => {
      const [name, ...tokens] = d.trim().split(/\s+/);
      return [name!, tokens];
    }),
  );
}

const bootOf = (html: string) => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(scripts).toHaveLength(1);
  return scripts[0]!;
};

describe("the frame's page (C8)", () => {
  it("production: two policies with exactly the decided Naver hosts, the headers, the key only in the page", async () => {
    const log = logCapture();
    const app = await buildApp(
      loadConfig({ NODE_ENV: "production", ...PRODUCTION_SETTINGS, NCP_MAPS_CLIENT_ID: SYNTHETIC_ID }),
      {
        webDist: fakeWebDist(),
        logStream: log.stream,
      },
    );
    apps.push(app);
    const res = await app.inject({ method: "GET", url: MAP_FRAME_PATH });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    const [a, b] = (res.headers as Record<string, string | string[] | undefined>)[
      "content-security-policy"
    ] as string[];
    expect([a, b]).toEqual([...mapFrameCsp(NAVER_MAP_HOSTS)]);
    const d = directives(a!);
    const boot = bootOf(res.body);
    const hash = `'sha256-${crypto.createHash("sha256").update(boot, "utf8").digest("base64")}'`;
    // The hosts as decided — written out here, not read from the constant (#362 round 1): named hosts only, the map
    // script's own, the one of its style and tiles (script and pictures, #419 C1) and two static hosts for pictures; no
    // style, font or other connection host. How a host is added: map-frame.ts `NAVER_MAP_HOSTS`.
    expect(d.get("script-src")).toEqual([hash, "https://oapi.map.naver.com", "https://nrbe.pstatic.net"]);
    expect(d.get("img-src")).toEqual([
      "https://oapi.map.naver.com",
      "https://map.pstatic.net",
      "https://ssl.pstatic.net",
      "https://nrbe.pstatic.net",
      "data:",
      "blob:",
    ]);
    expect(d.get("connect-src")).toEqual(["https://oapi.map.naver.com"]);
    expect(d.get("style-src")).toEqual(["'unsafe-inline'"]);
    expect(d.get("font-src")).toEqual(["'none'"]);
    // No wildcard anywhere, nothing of our own origin but who may frame it, no plain http.
    for (const [name, tokens] of d) {
      if (name !== "frame-ancestors") expect(tokens, name).not.toContain("'self'");
      expect(
        tokens.filter((t) => t.includes("*") || t.startsWith("http:")),
        name,
      ).toEqual([]);
    }
    for (const [name, value] of [
      ["sandbox", ["allow-scripts"]],
      ["default-src", ["'none'"]],
      ["frame-src", ["'none'"]],
      ["worker-src", ["'none'"]],
      ["object-src", ["'none'"]],
      ["form-action", ["'none'"]],
      ["base-uri", ["'none'"]],
      ["frame-ancestors", ["'self'"]],
      ["webrtc", ["'block'"]],
    ] as const)
      expect(d.get(name), name).toEqual(value);
    expect(a).not.toContain("allow-same-origin");
    // Policy B: no external script but the map script's hosts (a hash alone would admit one by its integrity).
    expect(b).toBe("script-src 'unsafe-inline' https://oapi.map.naver.com https://nrbe.pstatic.net");
    expect(res.headers["x-dns-prefetch-control"]).toBe("off");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(res.headers["permissions-policy"]).toContain("geolocation=()");
    expect(res.headers["cache-control"]).toBe("no-store");
    // The referrer Naver checks the service address by: our origin, never the path (the app sends none elsewhere).
    expect(res.body).toContain('<meta name="referrer" content="strict-origin">');
    // The browser key: in the page, as the map script's address — never masked (it is no known secret), never logged.
    expect(res.body).toContain(`data-sdk="${naverMapScript(SYNTHETIC_ID)}"`);
    expect(naverMapScript(SYNTHETIC_ID)).toBe(
      `https://oapi.map.naver.com/openapi/v3/maps.js?${NAVER_MAP_KEY_PARAM}=${SYNTHETIC_ID}`,
    );
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.body).not.toContain(SYNTHETIC_ID);
    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.headers["content-security-policy"]).toBe(APP_CSP);
    expect(page.body).not.toContain(SYNTHETIC_ID);
    expect(log.raw.join("")).not.toContain(SYNTHETIC_ID);
    // No stand-in in production without the e2e flags.
    const fake = await app.inject({ method: "GET", url: FAKE_MAP_SDK_PATH });
    expect(fake.body).not.toContain("naver={maps");
  });

  it("no key: the page has no map script — its boot says `unavailable` (C4 (a))", async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: "production", ...PRODUCTION_SETTINGS }), {
      webDist: fakeWebDist(),
      logger: false,
    });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: MAP_FRAME_PATH });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="map"></div>');
    expect(res.body).toBe(mapFrameHtml(undefined));
    const f = runFrame(null);
    expect(f.said()).toEqual(["unavailable"]);
    expect(f.listeners).toHaveLength(0);
  });

  it("a key is escaped into the attribute; the boot script and its hash are the same whatever the key", () => {
    const odd = naverMapScript('syn"<id>&x');
    expect(odd).toContain(`${NAVER_MAP_KEY_PARAM}=syn%22%3Cid%3E%26x`);
    const html = mapFrameHtml(odd);
    expect(html).not.toMatch(/data-sdk="[^"]*[<>]/);
    expect(bootOf(html)).toBe(bootOf(mapFrameHtml(undefined)));
  });

  it("the e2e stand-in: served only with FAKE_RUNTIME and FAKE_MAP_SDK, its policy limited to its own path", async () => {
    expect(loadConfig({ FAKE_MAP_SDK: "1" }).fakeMapSdk).toBe(false);
    const app = await buildApp(loadConfig({ NODE_ENV: "test", FAKE_RUNTIME: "1", FAKE_MAP_SDK: "1" }), {
      webDist: fakeWebDist(),
      logger: false,
    });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: MAP_FRAME_PATH, headers: { host: "127.0.0.1:3206" } });
    expect(res.headers["content-security-policy"]).toEqual([
      ...mapFrameCsp(fakeMapHosts("http://127.0.0.1:3206")),
    ]);
    // The stand-in's script address alone: no picture, style, font or connection host — its `/api` try is refused.
    const fake = directives(mapFrameCsp(fakeMapHosts("http://127.0.0.1:3206"))[0]!);
    expect(fake.get("script-src")!.slice(1)).toEqual([`http://127.0.0.1:3206${FAKE_MAP_SDK_PATH}`]);
    expect(fake.get("connect-src")).toEqual(["'none'"]);
    expect(fake.get("img-src")).toEqual(["data:", "blob:"]);
    expect(fake.get("font-src")).toEqual(["'none'"]);
    expect(res.body).toContain(`data-sdk="${FAKE_MAP_SDK_PATH}?${NAVER_MAP_KEY_PARAM}=synthetic-map-id"`);
    const sdk = await app.inject({ method: "GET", url: FAKE_MAP_SDK_PATH });
    expect(sdk.statusCode).toBe(200);
    expect(sdk.headers["content-type"]).toMatch(/^text\/javascript/);
    expect(sdk.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(sdk.body).toBe(FAKE_MAP_SDK);
  });

  it("the key's form: printable ASCII without spaces, 1–200 characters", () => {
    expect(() => loadConfig({ NCP_MAPS_CLIENT_ID: "has space" })).toThrow(/NCP_MAPS_CLIENT_ID/);
    expect(() => loadConfig({ NCP_MAPS_CLIENT_ID: "x".repeat(201) })).toThrow(/NCP_MAPS_CLIENT_ID/);
    expect(loadConfig({ NCP_MAPS_CLIENT_ID: "x".repeat(200) }).mapsClientId).toHaveLength(200);
    expect(loadConfig({}).mapsClientId).toBeUndefined();
  });
});

type Sent = { source: unknown; data: unknown };
type ScriptStub = { src?: string; onload?: () => void; onerror?: () => void };

/** The boot script in a stubbed window: what it posts the app, its listeners, the scripts it adds. */
function runFrame(sdk: string | null) {
  const posted: { m: unknown; target: string }[] = [];
  const listeners: ((e: Sent) => void)[] = [];
  const scripts: ScriptStub[] = [];
  const parent = { postMessage: (m: unknown, target: string) => posted.push({ m, target }) };
  const loads: ((e: { target: unknown }) => void)[] = [];
  const el = {
    getAttribute: (n: string) => (n === "data-sdk" ? sdk : null),
    // A picture's `load` does not bubble: the map's box hears it in the capture phase only.
    addEventListener: (type: string, fn: (e: { target: unknown }) => void, capture?: boolean) => {
      if (type === "load" && capture === true) loads.push(fn);
    },
  };
  const g: Record<string, unknown> = {
    RTCPeerConnection: function RTCPeerConnection() {},
    webkitRTCPeerConnection: function webkitRTCPeerConnection() {},
    RTCDataChannel: function RTCDataChannel() {},
    parent,
    document: {
      getElementById: (id: string) => (id === "map" ? el : null),
      createElement: () => ({}),
      head: { appendChild: (s: ScriptStub) => scripts.push(s) },
    },
    addEventListener: (type: string, fn: (e: Sent) => void) => {
      if (type === "message") listeners.push(fn);
    },
  };
  g.window = g;
  vm.runInContext(bootOf(mapFrameHtml(sdk ?? undefined)), vm.createContext(g));
  const made = {
    maps: [] as { o: Record<string, unknown> }[],
    markers: [] as Record<string, unknown>[],
    fit: [] as unknown[],
  };
  return {
    g,
    posted,
    listeners,
    scripts,
    parent,
    made,
    /** The state names the frame posted, in order (every one to "*": the app's origin is not the frame's to know). */
    said: () =>
      posted.map((p) => {
        expect(p.target).toBe("*");
        return String((p.m as { type: string }).type).replace("agentlee:map-", "");
      }),
    send: (data: unknown, source: unknown = parent) => listeners.forEach((f) => f({ source, data })),
    /** A picture arrived inside the map's box (its own size). */
    picture: (width: number, height: number) =>
      loads.forEach((fn) => fn({ target: { naturalWidth: width, naturalHeight: height } })),
    /** Naver's script as a stand-in: what the boot script calls. */
    naver: () => {
      g.naver = {
        maps: {
          Map: function (
            this: { o: Record<string, unknown>; setOptions: unknown; fitBounds: unknown },
            _el: unknown,
            o: Record<string, unknown>,
          ) {
            this.o = { ...o };
            this.setOptions = (x: Record<string, unknown>) => Object.assign(this.o, x);
            this.fitBounds = (_bounds: unknown, margin: unknown) => made.fit.push(margin);
            made.maps.push(this);
          },
          LatLng: function (this: { lat: number; lng: number }, lat: number, lng: number) {
            this.lat = lat;
            this.lng = lng;
          },
          LatLngBounds: function () {},
          Marker: function (o: Record<string, unknown>) {
            made.markers.push(o);
          },
        },
      };
    },
  };
}

const PINS = [
  { n: 1, lat: 37.5547, lng: 126.9707 },
  { n: 2, lat: 37.556, lng: 126.972 },
];

describe("the frame's boot script (C4, C8)", () => {
  it("takes the WebRTC constructors away first; says `ready` and waits for the app's pins", () => {
    const f = runFrame("/sdk.js?k=1");
    for (const n of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"]) {
      expect(f.g[n], n).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(f.g, n)!.configurable).toBe(false);
    }
    expect(f.said()).toEqual(["ready"]);
    expect(f.scripts).toHaveLength(0);
  });

  it("only the parent's pins: another window's, another type, a second message — none loads the map script", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: PINS }, { other: true });
    f.send({ type: "agentlee:map-other", pins: PINS });
    f.send("agentlee:map-places");
    expect(f.scripts).toHaveLength(0);
    f.send({ type: MAP_MESSAGES.places, pins: PINS, drag: true });
    f.send({ type: MAP_MESSAGES.places, pins: PINS });
    expect(f.scripts).toHaveLength(1);
    expect(f.scripts[0]!.src).toBe("/sdk.js?k=1");
  });

  it("checks the pins again: numbers 1–5, finite coordinates inside Korea — the rest are not drawn", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({
      type: MAP_MESSAGES.places,
      pins: [
        ...PINS,
        { n: 3, lat: 48.85, lng: 2.35 },
        { n: 4, lat: "37.5", lng: 126.9 },
        { n: 6, lat: 37.5, lng: 126.9 },
        { n: 1.5, lat: 37.5, lng: 126.9 },
        { n: 5, lat: Number.NaN, lng: 126.9 },
        null,
      ],
      drag: true,
    });
    f.naver();
    f.scripts[0]!.onload!();
    expect(f.made.markers.map((m) => m.title)).toEqual(["1", "2"]);
    expect(f.made.markers.map((m) => (m.icon as { content: string }).content)).toEqual([
      '<div class="pin">1</div>',
      '<div class="pin">2</div>',
    ]);
    // Once, with room for a pin at every edge (#429 C8).
    expect(f.made.fit).toEqual([{ top: 48, right: 48, bottom: 48, left: 48 }]);
    expect(f.made.maps[0]!.o).toMatchObject({
      scrollWheel: false,
      draggable: true,
      pinchZoom: true,
      zoomControl: true,
    });
    f.picture(256, 256);
    expect(f.said()).toEqual(["ready", "loaded"]);
  });

  it("`loaded` only when a background tile arrived, once — not for the map object, the logo or a failed tile (#419 C2)", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: PINS, drag: true });
    f.naver();
    f.scripts[0]!.onload!();
    expect(f.made.maps).toHaveLength(1);
    expect(f.said(), "the object made").toEqual(["ready"]);
    f.picture(1, 1);
    f.picture(90, 20);
    expect(f.said(), "the 1 px stand-in of a failed tile, the logo").toEqual(["ready"]);
    f.picture(512, 512);
    f.picture(512, 512);
    expect(f.said()).toEqual(["ready", "loaded"]);
  });

  it("no valid pin: `failed`, no map script", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: [{ n: 1, lat: 0, lng: 0 }] });
    expect(f.scripts).toHaveLength(0);
    expect(f.said()).toEqual(["ready", "failed"]);
  });

  it("the script does not load (404): `failed` once — a later load draws nothing (C4 (b))", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: PINS });
    f.scripts[0]!.onerror!();
    f.naver();
    f.scripts[0]!.onload!();
    expect(f.made.maps).toHaveLength(0);
    expect(f.said()).toEqual(["ready", "failed"]);
  });

  it("the provider refuses the key — before or after the map is made: `failed`, once (C4 (c))", () => {
    const before = runFrame("/sdk.js?k=1");
    before.send({ type: MAP_MESSAGES.places, pins: PINS });
    (before.g.navermap_authFailure as () => void)();
    before.naver();
    before.scripts[0]!.onload!();
    expect(before.made.maps).toHaveLength(0);
    expect(before.said()).toEqual(["ready", "failed"]);

    const after = runFrame("/sdk.js?k=1");
    after.send({ type: MAP_MESSAGES.places, pins: PINS });
    after.naver();
    after.scripts[0]!.onload!();
    after.picture(256, 256);
    (after.g.navermap_authFailure as () => void)();
    (after.g.navermap_authFailure as () => void)();
    expect(after.said()).toEqual(["ready", "loaded", "failed"]);

    // Refused between the object and its first tile: a tile that still comes changes nothing.
    const between = runFrame("/sdk.js?k=1");
    between.send({ type: MAP_MESSAGES.places, pins: PINS });
    between.naver();
    between.scripts[0]!.onload!();
    (between.g.navermap_authFailure as () => void)();
    between.picture(256, 256);
    expect(between.said()).toEqual(["ready", "failed"]);
  });

  it("the script loads but has no map API: `failed`", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: PINS });
    f.scripts[0]!.onload!();
    expect(f.said()).toEqual(["ready", "failed"]);
  });

  /** Every way the map moves or zooms, all off (a touch screen before '지도 움직이기') or all on. */
  const MOVES = (on: boolean) => ({
    draggable: on,
    pinchZoom: on,
    zoomControl: on,
    keyboardShortcuts: on,
    disableDoubleTapZoom: !on,
    disableDoubleClickZoom: !on,
    disableTwoFingerTapZoom: !on,
  });

  it("a touch screen: no drag and no zoom of any kind — buttons, pinch, taps — until '지도 움직이기' (C3, S7)", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.interact, on: true });
    f.send({ type: MAP_MESSAGES.places, pins: PINS, drag: false });
    f.naver();
    f.scripts[0]!.onload!();
    expect(f.made.maps[0]!.o).toMatchObject({ ...MOVES(false), scrollWheel: false });
    f.send({ type: MAP_MESSAGES.interact, on: true });
    expect(f.made.maps[0]!.o).toMatchObject({ ...MOVES(true), scrollWheel: false });
    // Only the parent's own message turns it back off; another window's, or anything but `true`, is off.
    f.send({ type: MAP_MESSAGES.interact, on: false }, { other: true });
    expect(f.made.maps[0]!.o).toMatchObject(MOVES(true));
    f.send({ type: MAP_MESSAGES.interact, on: "yes" });
    expect(f.made.maps[0]!.o).toMatchObject({ ...MOVES(false), scrollWheel: false });
  });

  it("a desktop: drag and the zoom buttons from the start; the wheel never (the page scrolls)", () => {
    const f = runFrame("/sdk.js?k=1");
    f.send({ type: MAP_MESSAGES.places, pins: PINS, drag: true });
    f.naver();
    f.scripts[0]!.onload!();
    expect(f.made.maps[0]!.o).toMatchObject({ ...MOVES(true), scrollWheel: false });
  });
});
