import type { Page } from "@playwright/test";

/** A microphone made in the page (#477): a tone into a stream only — never the speakers, no real device asked for. */
export async function voiceMic(page: Page) {
  await page.addInitScript(() => {
    const opened: MediaStreamTrack[] = [];
    Object.assign(window, { openedTracks: opened, loadedOnce: Math.random() });
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const tone = ctx.createOscillator();
      const out = ctx.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      opened.push(...out.stream.getTracks());
      return out.stream;
    };
  });
}
export type Opened = { openedTracks: MediaStreamTrack[]; loadedOnce: number };
export const tracks = (page: Page) =>
  page.evaluate(() => (window as unknown as Opened).openedTracks.map((t) => t.readyState));
