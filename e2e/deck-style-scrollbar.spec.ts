import { expect, test } from "@playwright/test";
import { dialog, longest, misfits, openDialog, openDocument } from "./deck-style-dialog-helpers.js";

/**
 * #591 ②, B7: the window that picks a deck's style beside a vertical scrollbar that takes room of its own. Headless
 * Chromium hides scrollbars: this file shows classic ones, as thread-follow-scrollbar.spec.ts does.
 */
test.use({
  serviceWorkers: "block",
  launchOptions: {
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-features=OverlayScrollbar,FluentOverlayScrollbar"],
  },
});

for (const long of [false, true])
  test(`B7: beside a scrollbar everything still fits, the samples whole — ${long ? "the longest a file may say" : "the styles there are"}`, async ({
    page,
    baseURL,
  }, info) => {
    test.skip(info.project.name !== "desktop", "a scrollbar that takes room: the desktop project");
    await openDocument(page, baseURL!);
    if (long) await longest(page);
    await openDialog(page);
    const seen: Record<string, string[]> = {};
    for (const width of [390, 389, 360, 359, 358, 320]) {
      await page.setViewportSize({ width, height: 500 });
      const bar = await dialog(page).evaluate((d) => (d as HTMLElement).offsetWidth - d.clientWidth - 2);
      expect(bar, `a scrollbar at ${width}`).toBeGreaterThan(5);
      seen[width] = await misfits(page);
    }
    expect(Object.entries(seen).filter(([, bad]) => bad.length)).toEqual([]);
  });
