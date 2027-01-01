import type { Page } from "@playwright/test";

/**
 * A microphone made in the page (#477): a tone into a stream only — never the speakers, no real device asked for.
 * `silent`: nothing but what `speak` says into it (#655).
 */
export async function voiceMic(page: Page, silent = false) {
  await page.addInitScript((silent) => {
    const opened: MediaStreamTrack[] = [];
    Object.assign(window, { openedTracks: opened, loadedOnce: Math.random() });
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const tone = ctx.createOscillator();
      const loud = new GainNode(ctx, { gain: silent ? 0 : 1 });
      const out = ctx.createMediaStreamDestination();
      tone.connect(loud).connect(out);
      tone.start();
      opened.push(...out.stream.getTracks());
      Object.assign(window, {
        speak: async (ms: number) => {
          loud.gain.value = 0.3;
          await new Promise((r) => setTimeout(r, ms));
          loud.gain.value = 0;
        },
      });
      return out.stream;
    };
  }, silent);
}
/** Says something into the silent microphone for so long; returned: when it stopped (this page's clock). */
export const speak = (page: Page, ms: number) =>
  page.evaluate(async (ms) => {
    await (window as unknown as { speak: (ms: number) => Promise<void> }).speak(ms);
    return Date.now();
  }, ms);
export type Opened = { openedTracks: MediaStreamTrack[]; loadedOnce: number };
export const tracks = (page: Page) =>
  page.evaluate(() => (window as unknown as Opened).openedTracks.map((t) => t.readyState));
