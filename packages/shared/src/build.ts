/**
 * 새 버전 안내 (#262). The build of the web app is named by its entry module's file name (`index-<hash>.js`, as Vite
 * writes it into `index.html`): the server reads it from the `index.html` it serves and sends it on every `/api`
 * answer in this header; the page compares it with the entry script it was loaded from. No build (development: the
 * page loads `/src/main.tsx`) → no name, nothing compared.
 */
export const APP_BUILD_HEADER = "X-App-Build";

const ENTRY_FILE = /\/assets\/(index-[A-Za-z0-9_-]+\.js)$/;

/** The build name in a script address (`/assets/index-DbbmUyO-.js` or a full URL of it), else undefined. */
export function buildIdFromSrc(src: string | null | undefined): string | undefined {
  if (!src) return undefined;
  const path = src.split(/[?#]/, 1)[0] ?? "";
  return ENTRY_FILE.exec(path)?.[1];
}

const SCRIPT_TAG = /<script\b([^>]*)>/gi;
const TYPE_MODULE = /(?:^|\s)type\s*=\s*(?:"module"|'module'|module(?=[\s/]|$))/i;
const SRC_ATTR = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** The build name of a built `index.html`: the first module script whose address is an entry file. */
export function buildIdFromHtml(html: string): string | undefined {
  for (const m of html.matchAll(SCRIPT_TAG)) {
    const attrs = m[1] ?? "";
    if (!TYPE_MODULE.test(attrs)) continue;
    const src = SRC_ATTR.exec(attrs);
    const id = buildIdFromSrc(src?.[1] ?? src?.[2] ?? src?.[3]);
    if (id) return id;
  }
  return undefined;
}
