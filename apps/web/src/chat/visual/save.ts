/**
 * Saving a drawing as a file (#200, shared by mermaid diagrams and answer charts since #265): a blob through a
 * temporary link, and a PNG drawn from an SVG image on a background colour.
 */

/** Saves a blob as a file (a temporary link; its object URL is released right after). */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const MAX_CANVAS = 8192;

/**
 * An SVG image (`url`, of `width` × `height`) as a PNG twice its size on `background` — the panel colour of the theme
 * the picture was drawn with —, drawn from the image, never from SVG text in the page. False when it could not be made.
 */
export async function savePng(
  url: string,
  size: { width: number; height: number },
  background: string,
  name: string,
): Promise<boolean> {
  try {
    const el = new Image();
    el.src = url;
    await el.decode();
    const scale = Math.min(2, MAX_CANVAS / size.width, MAX_CANVAS / size.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(size.width * scale));
    canvas.height = Math.max(1, Math.round(size.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return false;
    saveBlob(blob, name);
    return true;
  } catch {
    return false;
  }
}

/** A file name from a title: what a file system refuses taken out, `fallback` when nothing is left. */
export function fileBase(title: string | undefined, fallback: string): string {
  const t = (title ?? "")
    // eslint-disable-next-line no-control-regex -- control characters are what a file name cannot hold
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return t.replace(/^\.+/, "") || fallback;
}
