import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { DeckStyle, DeckStylesResponse } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { deckStyles } from "../src/artifacts/deck-sample.js";
import { readStyles, StyleError } from "../src/artifacts/deck-style.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The styles a deck's window shows, one made-up slide drawn in each (#591 ②, B1 B5 B6): the server's side. The window
 * itself: e2e/deck-style-dialog.spec.ts.
 */
const LOCAL = { host: "localhost:3000" };
let app: FastifyInstance | undefined;
afterEach(async () => {
  readStyles.clear();
  await app?.close();
  app = undefined;
});
/** What a style's file says of itself. */
const said = (id: DeckStyle, name: string) =>
  new RegExp(`^${name}: (.*)$`, "m").exec(
    fs.readFileSync(new URL(`../deck-styles/${id}/DESIGN.md`, import.meta.url), "utf8"),
  )![1];

describe("the styles to pick from (#591 ②)", () => {
  it("B1: over the API, to anyone signed in and nobody else: every style in its order, named as its file says", async () => {
    app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db: createTestDb() });
    const { cookies } = await createFamily(app);
    const get = (cookie?: string) =>
      app!.inject({ url: "/api/deck-styles", headers: { ...LOCAL, ...(cookie ? { cookie } : {}) } });
    expect((await get()).statusCode).toBe(401);
    for (const cookie of [cookies.owner, cookies.stranger]) {
      const r = await get(cookie);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      const { styles, broken } = DeckStylesResponse.parse(r.json());
      expect(broken).toEqual([]);
      expect(styles.map(({ id, name, description }) => ({ id, name, description }))).toEqual(
        DeckStyle.options.map((id) => ({
          id,
          name: said(id, "name"),
          description: said(id, "description"),
        })),
      );
    }
  });

  it("B5: a sample is what draws every deck, its script alone taken out: nothing from outside, no block that failed", () => {
    for (const { id, name, sample } of deckStyles().styles) {
      expect(sample).toContain(`data-style="${id}"`);
      for (const no of ["<script", "http", "src=", 'class="vz-failed'])
        expect(sample, `${id}: ${no}`).not.toContain(no);
      // The slide's own words, put through the deck's function again.
      const page = deckHtml(name, ["# 하나"], id);
      const script = /<script>[\s\S]*?<\/script>/.exec(page)![0];
      const shell = page.replace(script, "").split(/<section[\s\S]*<\/section>/);
      expect(shell).toHaveLength(2);
      expect(sample.startsWith(shell[0]!), id).toBe(true);
      expect(sample.endsWith(shell[1]!), id).toBe(true);
      expect(sample.match(/<section /g)).toHaveLength(1);
    }
  });

  it("B6: a style whose file is wrong is left out and named, the others stay; any other error is not hidden", () => {
    for (const wrong of [["conclusion"], ["basic"], [...DeckStyle.options]] as DeckStyle[][]) {
      readStyles.clear();
      for (const id of wrong) readStyles.set(id, new StyleError("missing: rounded.box"));
      const { styles, broken } = deckStyles();
      expect(broken).toEqual(wrong);
      expect(styles.map((s) => s.id)).toEqual(DeckStyle.options.filter((id) => !wrong.includes(id)));
    }
    readStyles.clear();
    readStyles.get = () => {
      throw new TypeError("not a style's");
    };
    try {
      expect(() => deckStyles()).toThrow(TypeError);
    } finally {
      Reflect.deleteProperty(readStyles, "get");
    }
  });
});
