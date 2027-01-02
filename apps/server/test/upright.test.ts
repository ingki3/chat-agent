import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { runIsolated } from "../src/isolation/sandbox.js";
import { speechTools } from "../src/media/speech-audio.js";
import { imageSize, stripImage } from "../src/media/strip.js";
import { orientationOf, sandboxedUpright, uprightBy, uprightOptions } from "../src/media/upright.js";

/** #743: a photo stored lying down, turned as the screen shows it. Every picture here is made up. */
const dirs: string[] = [];
const tmp = () => {
  dirs.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "upright-"))));
  return dirs.at(-1)!;
};
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const u16 = (v: number, le = false) => {
  const b = Buffer.alloc(2);
  if (le) b.writeUInt16LE(v);
  else b.writeUInt16BE(v);
  return b;
};
const u32 = (v: number, le = false) => {
  const b = Buffer.alloc(4);
  if (le) b.writeUInt32LE(v);
  else b.writeUInt32BE(v);
  return b;
};
type Entry = { tag?: number; type?: number; count?: number; value: number };
/** An EXIF block with these entries; an entry without a tag is the orientation. */
const exif = (entries: Entry[], o: { le?: boolean; magic?: number; count?: number } = {}) => {
  const le = o.le ?? false;
  return Buffer.concat([
    Buffer.from(le ? "II" : "MM"),
    u16(o.magic ?? 42, le),
    u32(8, le),
    u16(o.count ?? entries.length, le),
    ...entries.flatMap(({ tag = 0x0112, type = 3, count = 1, value }) => [
      u16(tag, le),
      u16(type, le),
      u32(count, le),
      ...(type === 3 ? [u16(value, le), u16(0)] : [u32(value, le)]),
    ]),
    u32(0),
  ]);
};
const note = (value: number) => exif([{ value }]);
const chunk = (type: string, data: Buffer) => {
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([u32(data.length), td, u32(zlib.crc32(td))]);
};
const segment = (marker: number, data: Buffer) =>
  Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);
const app1 = (block: Buffer, head = "Exif\0\0") =>
  segment(0xe1, Buffer.concat([Buffer.from(head, "latin1"), block]));

const [W, H] = [64, 48];
const IDAT = (() => {
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      raw.set(
        y < H / 2 ? (x < W / 2 ? [255, 0, 0] : [0, 255, 0]) : x < W / 2 ? [0, 0, 255] : [255, 255, 255],
        y * (1 + W * 3) + 1 + x * 3,
      );
  return chunk("IDAT", zlib.deflateSync(raw));
})();
/** 64x48, its corners red, green, blue and white. */
const png = (before: Buffer[] = [], after: Buffer[] = []) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.concat([u32(W), u32(H), Buffer.from([8, 2, 0, 0, 0])])),
    ...before,
    IDAT,
    ...after,
    chunk("IEND", Buffer.alloc(0)),
  ]);
const SOS = segment(0xda, Buffer.alloc(8));
const jpgHead = (...parts: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts, SOS]);

describe("orientationOf: read where the browsers read it (#743)", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("orientation %i, in a JPEG and a PNG, either byte order", (value) => {
    for (const le of [false, true]) {
      expect(orientationOf(jpgHead(app1(exif([{ value }], { le }))), "jpg")).toBe(value);
      expect(orientationOf(png([chunk("eXIf", exif([{ value }], { le }))]), "png")).toBe(value);
    }
  });

  it("none, or none that can be read: 1", () => {
    for (const [name, block] of Object.entries({
      "0": note(0),
      "9": note(9),
      "another type": exif([{ type: 4, value: 6 }]),
      "two of them": exif([{ count: 2, value: 6 }]),
      "cut short": note(6).subarray(0, 20),
      "cut in its head": note(6).subarray(0, 9),
      "no byte order": Buffer.concat([Buffer.from("XX"), note(6).subarray(2)]),
      "not TIFF": exif([{ value: 6 }], { magic: 43 }),
      "another tag": exif([{ tag: 0x0100, value: 6 }]),
      empty: Buffer.alloc(0),
    })) {
      expect(orientationOf(jpgHead(app1(block)), "jpg"), name).toBe(1);
      expect(orientationOf(png([chunk("eXIf", block)]), "png"), name).toBe(1);
    }
    const xmp = Buffer.from('<rdf:Description tiff:Orientation="6"/>');
    expect(orientationOf(jpgHead(app1(xmp, "http://ns.adobe.com/xap/1.0/\0")), "jpg")).toBe(1);
    expect(orientationOf(jpgHead(segment(0xe2, app1(note(6)).subarray(4))), "jpg")).toBe(1);
    expect(orientationOf(Buffer.concat([jpgHead(), app1(note(6))]), "jpg"), "after the pixels").toBe(1);
    expect(orientationOf(png([], [chunk("eXIf", note(6))]), "png"), "after the pixels").toBe(1);
    const damaged = chunk("eXIf", note(6));
    damaged[damaged.length - 1]! ^= 1;
    expect(orientationOf(png([damaged]), "png"), "a chunk that fails its checksum").toBe(1);
    for (const b of [Buffer.alloc(0), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd8, 0xff, 0xe1])])
      for (const kind of ["jpg", "png", "webp"] as const) expect(orientationOf(b, kind)).toBe(1);
    const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPEXIF"), u32(26, true), note(6)]);
    expect(orientationOf(webp, "webp"), "a WebP goes as it is").toBe(1);
  });

  it("more than one: the first that can be used", () => {
    expect(orientationOf(jpgHead(app1(note(6)), app1(note(3))), "jpg")).toBe(6);
    expect(orientationOf(jpgHead(app1(note(1)), app1(note(6))), "jpg")).toBe(1);
    expect(orientationOf(jpgHead(app1(Buffer.alloc(0)), app1(note(6))), "jpg"), "an empty one").toBe(6);
    expect(orientationOf(png([chunk("eXIf", note(6)), chunk("eXIf", note(3))]), "png")).toBe(6);
    for (const first of [{ type: 4, value: 6 }, { value: 0 }, { value: 9 }])
      expect(orientationOf(jpgHead(app1(exif([first, { value: 6 }]))), "jpg")).toBe(6);
    expect(orientationOf(jpgHead(app1(exif([{ value: 3 }, { value: 6 }]))), "jpg")).toBe(3);
  });

  it("found behind other parts, other entries and in a list that claims more than it has", () => {
    const jfif = segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
    const sof = segment(0xc0, Buffer.from([8, 0, H, 0, W, 1, 1, 0x11, 0]));
    const xmp = app1(Buffer.from("<x/>"), "http://ns.adobe.com/xap/1.0/\0");
    const fill = Buffer.from([0xff, 0xff]);
    expect(orientationOf(jpgHead(jfif, xmp, fill, app1(note(8)), sof), "jpg")).toBe(8);
    expect(orientationOf(jpgHead(jfif, sof, app1(note(8))), "jpg")).toBe(8);
    expect(orientationOf(jpgHead(app1(note(8), "Exif\0\xff")), "jpg")).toBe(8);
    const long = exif([{ tag: 0x0100, value: 1 }, { value: 8 }], { count: 200 });
    expect(orientationOf(jpgHead(app1(long)), "jpg")).toBe(8);
    expect(orientationOf(png([chunk("gAMA", u32(45455)), chunk("eXIf", long)]), "png")).toBe(8);
  });

  it("walked as the stripping walks it: found in all that it takes, not past where it refuses", () => {
    const sof = segment(0xc0, Buffer.from([8, 0, H, 0, W, 1, 1, 0x11, 0]));
    const whole = (...parts: Buffer[]) =>
      Buffer.concat([jpgHead(...parts, app1(note(6)), sof), Buffer.from([0x12, 0xff, 0xd9])]);
    const fill = (n: number) => Buffer.alloc(n, 0xff);
    const times = (n: number, ...part: Buffer[]) => Array<Buffer>(n).fill(Buffer.concat(part));
    const comment = segment(0xfe, Buffer.alloc(0));
    const text = chunk("tEXt", Buffer.from("a\0b"));
    const noted = (n: number) => png([...times(n, text), chunk("eXIf", note(6))]);
    // At most 4096 parts, three of them after the note in the JPEG, two after it and one before in the PNG.
    for (const [name, kind, b, taken] of [
      ["64 parts behind 63 fill bytes each", "jpg", whole(...times(64, fill(63), comment)), true],
      ["64 fill bytes", "jpg", whole(fill(64)), true],
      ["65 fill bytes", "jpg", whole(fill(65)), false],
      ["65 fill bytes, further on", "jpg", whole(comment, fill(65), comment), false],
      ["as many parts as may be, each filled", "jpg", whole(...times(4092, fill(64), comment)), true],
      ["as many, without data", "jpg", whole(...times(4092, Buffer.from([0xff, 0x01]))), true],
      ["the note past the last part", "jpg", whole(...times(4096, comment)), false],
      ["as many chunks as may be", "png", noted(4092), true],
      ["the note past the last chunk", "png", noted(4095), false],
    ] as const) {
      expect(stripImage(b, kind) !== null, `${name}: taken`).toBe(taken);
      expect(orientationOf(b, kind), name).toBe(taken ? 6 : 1);
    }
    for (const b of [whole(...times(4093, comment)), noted(4093)])
      expect(stripImage(b, b[0] === 0xff ? "jpg" : "png"), "one part more").toBeNull();
  });
});

describe("the run of one turn (#743)", () => {
  const tools = { exe: "/opt/ff/ffmpeg", trusted: ["/opt/ff"] };
  const job = { input: "/w/in/in.jpg", output: "/w/out/out.jpg", orientation: 6, maxBytes: 1000 };

  it("its limits, one frame, ffmpeg's own turning off, nothing read or written but its folder", () => {
    const o = uprightOptions(tools, job);
    expect(o).toMatchObject({
      command: tools.exe,
      network: "none",
      read: ["/w/in"],
      write: ["/w/out"],
      timeoutMs: 15_000,
      maxRssBytes: 1024 ** 3,
    });
    const line = o.args.join(" ");
    for (const part of ["-noautorotate", "-xerror", "-frames:v 1", "-map_metadata -1", "-vf transpose=1"])
      expect(line).toContain(part);
    expect(line).toContain("-fs 1001 ");
    expect(line).toContain("-c:v mjpeg -q:v 3");
    expect(uprightOptions(tools, { ...job, output: "/w/out/out.png" }).args.join(" ")).toContain("-c:v png");
  });

  it("ended by a limit, broken off, too large, another size, no picture: nothing — and no folder left", async () => {
    const turned = Buffer.from(png());
    turned.writeUInt32BE(H, 16);
    turned.writeUInt32BE(W, 20);
    const done = { code: 0, signal: null, killed: null };
    const go = async (r: object | Error, out: Buffer | undefined, maxBytes = 4096) => {
      const dataDir = tmp();
      const up = uprightBy(tools, dataDir, (async (o: Parameters<typeof runIsolated>[0]) => {
        expect(fs.readFileSync(path.join(o.read[0]!, "in.png"))).toEqual(png());
        if (out) fs.writeFileSync(o.args.at(-1)!, out);
        if (r instanceof Error) throw r;
        return r;
      }) as typeof runIsolated);
      const shown = await up({ kind: "png", data: png(), width: W, height: H, orientation: 6 }, { maxBytes });
      expect(fs.readdirSync(path.join(dataDir, "speech-scratch"))).toEqual([]);
      return shown;
    };
    expect(await go(done, turned)).toEqual({ mediaType: "image/png", data: turned, width: H, height: W });
    for (const killed of ["timeout", "memory", "output", "aborted"])
      expect(await go({ code: null, signal: "SIGKILL", killed }, turned), killed).toBeUndefined();
    expect(await go({ ...done, code: 1 }, turned)).toBeUndefined();
    expect(await go(new Error("no sandbox"), turned)).toBeUndefined();
    expect(await go(done, turned, turned.length - 1)).toBeUndefined();
    expect(await go(done, png()), "not turned").toBeUndefined();
    expect(await go(done, Buffer.from("no picture"))).toBeUndefined();
    expect(await go(done, undefined)).toBeUndefined();
  });

  it("not on this server: none", () => {
    expect(sandboxedUpright({ dataDir: tmp(), platform: "linux" })).toBeUndefined();
  });
});

const real = speechTools(undefined, "/nonexistent");
describe.runIf(real)("the real ffmpeg, sandboxed (macOS only) (#743)", () => {
  const ffmpeg = (cwd: string, ...args: string[]) => {
    const limits = { maxBuffer: 1e8, timeout: 10_000, killSignal: "SIGKILL" } as const;
    const r = spawnSync(real!.ffmpeg.exe, ["-nostdin", "-v", "error", ...args], { cwd, ...limits });
    if (r.error || r.status !== 0) throw r.error ?? new Error(`ffmpeg ${r.signal ?? r.status}: ${r.stderr}`);
    return r;
  };
  const made = (name: string, ...args: string[]) => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "in.png"), png());
    ffmpeg(d, ...args, name);
    return fs.readFileSync(path.join(d, name));
  };
  /** Size and the four corners' colours, left to right, top to bottom. */
  const look = (b: Buffer, kind: string) => {
    const d = tmp();
    fs.writeFileSync(path.join(d, `a.${kind}`), b);
    const out = ffmpeg(d, "-i", `a.${kind}`, "-c:v", "ppm", "-pix_fmt", "rgb24", "-f", "image2pipe", "-");
    const m = /^P6\n(\d+) (\d+)\n255\n/.exec(out.stdout.toString("latin1", 0, 40))!;
    const [w, h] = [Number(m[1]), Number(m[2])];
    const at = (x: number, y: number) => {
      const p = m[0].length + (y * w + x) * 3;
      const bits = [0, 1, 2].map((k) => Number(out.stdout[p + k]! > 128)).join("");
      return ({ "100": "R", "010": "G", "001": "B", "111": "W" } as Record<string, string>)[bits] ?? "?";
    };
    return `${w}x${h} ${at(8, 8)}${at(w - 8, 8)}${at(8, h - 8)}${at(w - 8, h - 8)}`;
  };
  /** What Chrome and Safari draw for each orientation of this picture. */
  const SHOWN: Readonly<Record<number, string>> = {
    2: "64x48 GRWB",
    3: "64x48 WBGR",
    4: "64x48 BWRG",
    5: "48x64 RBGW",
    6: "48x64 BRWG",
    7: "48x64 WGBR",
    8: "48x64 GWRB",
  };
  const bare = (b: Buffer, kind: "jpg" | "png") => {
    const data = stripImage(b, kind)!;
    return { kind, data, ...imageSize(data, kind)! };
  };

  it.each(["jpg", "png"] as const)(
    "a %s turned as the browsers show it, nothing added to it",
    async (kind) => {
      const dataDir = tmp();
      const up = sandboxedUpright({ dataDir })!;
      const p = bare(
        kind === "png" ? png() : made("a.jpg", "-i", "in.png", "-q:v", "2", "-pix_fmt", "yuvj444p"),
        kind,
      );
      await Promise.all(
        Object.entries(SHOWN).map(async ([orientation, shown]) => {
          const r = (await up({ ...p, orientation: Number(orientation) }, { maxBytes: 4e6 }))!;
          expect(look(r.data, kind), orientation).toBe(shown);
          expect(shown).toContain(`${r.width}x${r.height} `);
          expect(r.mediaType).toBe(kind === "jpg" ? "image/jpeg" : "image/png");
          expect(stripImage(r.data, kind)).toEqual(r.data);
          expect(r.data.toString("latin1")).not.toContain("Lavc");
        }),
      );
      expect(fs.readdirSync(path.join(dataDir, "speech-scratch"))).toEqual([]);
    },
  );

  it("a moving PNG: its first picture; grey, 4:2:0 and a palette with clear places work", async () => {
    const up = sandboxedUpright({ dataDir: tmp() })!;
    const go = (b: Buffer, kind: "jpg" | "png") =>
      up({ ...bare(b, kind), orientation: 6 }, { maxBytes: 4e6 });
    const moving = made("m.png", ..."-f lavfi -i testsrc2=s=64x48:r=5:d=1 -plays 0 -f apng".split(" "));
    expect(moving.includes("fdAT")).toBe(true);
    const still = (await go(moving, "png"))!;
    expect(still).toMatchObject({ width: 48, height: 64 });
    for (const part of ["acTL", "fcTL", "fdAT"]) expect(still.data.includes(part)).toBe(false);
    for (const [name, format] of [
      ["g.jpg", "gray"],
      ["h.jpg", "yuvj420p"],
      ["p.png", "pal8"],
      ["r.png", "rgba64be"],
    ] as const) {
      const kind = name.endsWith("jpg") ? "jpg" : "png";
      const b = made(name, "-i", "in.png", "-pix_fmt", format);
      expect(await go(b, kind), format).toMatchObject({ width: 48, height: 64 });
    }
  });

  it("a broken one, one too large, one stopped: nothing, and no folder left", async () => {
    const dataDir = tmp();
    const up = sandboxedUpright({ dataDir })!;
    const p = bare(made("a.jpg", ..."-f lavfi -i testsrc2=s=640x480 -frames:v 1".split(" ")), "jpg");
    const go = (data: Buffer, o: { maxBytes?: number; signal?: AbortSignal } = {}) =>
      up({ ...p, data, orientation: 6 }, { maxBytes: 4e6, ...o });
    const broken = Buffer.from(p.data);
    broken.fill(0xff, broken.length >> 1, (broken.length >> 1) + 2000);
    const cut = png();
    cut.fill(0, cut.indexOf("IDAT") + 10, cut.indexOf("IDAT") + 40);
    const stop = new AbortController();
    const stopped = go(p.data, { signal: stop.signal });
    stop.abort();
    expect(
      await Promise.all([
        go(broken),
        up({ ...bare(cut, "png"), orientation: 6 }, { maxBytes: 4e6 }),
        go(p.data, { maxBytes: 5000 }),
        stopped,
        go(p.data, { signal: AbortSignal.abort() }),
      ]),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect((await go(p.data))?.width).toBe(480);
    expect(fs.readdirSync(path.join(dataDir, "speech-scratch"))).toEqual([]);
  });
});
