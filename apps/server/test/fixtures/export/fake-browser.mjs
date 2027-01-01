// A stand-in for the headless browser (#51 host-survival tests): speaks the DevTools pipe (fd 3 in, fd 4 out) and
// misbehaves the way a crashed or compromised renderer could, chosen by argv[2]. `orphan` (#170): answers nothing
// and, like the real shell, keeps running when the pipe closes.
import fs from "node:fs";
import net from "node:net";

const mode = process.argv[2];
// `exit127` (#170): a browser that starts and exits 127 by itself (not an exec failure).
if (mode === "exit127") process.exit(127);
// `fit-ok`, `fit-error` (#621): what a deck's step answers, alone or with an error of the page.
// $PIDFILE (#170): the stand-in records its pid as it starts (a test can then check it never outlived its watchdog).
if (process.env.PIDFILE) fs.writeFileSync(process.env.PIDFILE, String(process.pid));
// $FD5FILE (#170): what it got as fd 5 — the lock's inode, and whether it can write through it (it must not).
if (process.env.FD5FILE) {
  let ino = null;
  let writable = false;
  try {
    ino = fs.fstatSync(5).ino;
    fs.writeSync(5, "x");
    writable = true;
  } catch {
    // EBADF: not open, or not open for writing
  }
  fs.writeFileSync(process.env.FD5FILE, JSON.stringify({ pid: process.pid, ino, writable }));
}
const input = new net.Socket({ fd: 3, readable: true, writable: false });
const output = new net.Socket({ fd: 4, readable: false, writable: true });
const send = (raw) => output.write(raw + "\0");
const json = (v) => send(JSON.stringify(v));
let buf = "";
let first = true;
// `echo` (#292): asks for the document as the real shell does, and gives back what it was handed as the PDF or PNG.
let doc = "";
// The document's id (#216), as the real shell gives it: with the navigation and, asked for, as the page's. The modes
// `navigate-*`, `page-*` and `both-*` give something else there; `navigate-error` and `page-unreachable` keep the id but
// say that the document could not be opened. `*-noload`: the load event never comes.
const DOC = "D0C";
let captured = false;
// `draw*` (#183): two pages, as the real shell gives them — the drawing page (t1, s1), then the document's (t2, s2) —
// and `echo` for the document. A diagram's source says what it is drawn as (`drawn`). `draw-late`: the second diagram is
// answered only once the server has stopped it; `draw-silent`: never. `draw-open-late`: the page is made after $DRAW_LATE_MS. `draw-early`: the
// page's end is told before the reply to its closing. `draw-stuck`: never — only its session's end and other pages'.
// `draw-other`: the printed page is another document (as `page-other`). `draw-undiscovered`: finding pages is refused;
// `draw-discover-silent`: never answered; `draw-no-page`: the drawing page is refused.
const draws = mode.startsWith("draw");
let pages = 0;
let late;
input.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\0")) !== -1) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    handle(msg);
  }
});
if (mode === "orphan") setInterval(() => {}, 1000);
else input.on("end", () => process.exit(0));

/** The document's id as the stand-in tells it `at` "navigate" or "page". */
function idAt(at) {
  const [where, what] = mode.split("-");
  const wrong = { none: {}, empty: { loaderId: "" }, number: { loaderId: 5 } }[what];
  return wrong && (where === at || where === "both") ? wrong : { loaderId: DOC };
}

/** A diagram as `drawForExport` answers it: its source as the one label; `SIZE n`: n characters; `BAD …`: what follows. */
function drawn(source) {
  const [, size, rest] = /^(?:SIZE (\d+)|BAD ([^]*))/.exec(source) ?? [];
  const svg = (pad) => `<svg xmlns="http://www.w3.org/2000/svg" data-p="${pad}"><text>${source}</text></svg>`;
  const text = rest ?? svg("x".repeat(size ? Number(size) - svg("").length : 0));
  return source === "NULL" ? null : { svg: text, width: 90, height: 40, text: source };
}

function handle(m) {
  if (mode === "hang" || mode === "orphan") return;
  if (first) {
    first = false;
    if (mode === "null") return send("null");
    if (mode === "badjson") return send("{oops");
    if (mode === "array") return send("[1,2]");
    if (mode === "wrong-id") return json({ id: String(m.id), result: {} });
    if (mode === "unknown-id") return json({ id: 999999, result: {} });
    if (mode === "bad-result") return json({ id: m.id, result: "x" });
    if (mode === "bad-reply") return json({ id: m.id, result: { targetId: 5 } });
    if (mode === "huge") return json({ id: m.id, result: { targetId: "t".repeat(2 * 1024 * 1024) } });
  }
  switch (m.method) {
    case "Target.setDiscoverTargets":
      if (mode === "draw-undiscovered") return json({ id: m.id, error: { code: -32000, message: "no" } });
      return mode === "draw-discover-silent" ? undefined : json({ id: m.id, result: {} });
    case "Target.createTarget": {
      if (mode === "draw-no-page" && ++pages === 1)
        return json({ id: m.id, error: { code: -32000, message: "no" } });
      const reply = { id: m.id, result: { targetId: draws ? `t${++pages}` : "t1" } };
      if (mode === "draw-open-late" && pages === 1)
        return setTimeout(() => json(reply), Number(process.env.DRAW_LATE_MS));
      return json(reply);
    }
    case "Target.attachToTarget":
      return json({ id: m.id, result: { sessionId: m.params.targetId.replace("t", "s") } });
    case "Runtime.evaluate":
      if (mode.startsWith("fit-")) {
        const error = mode === "fit-error" ? { exceptionDetails: { exceptionId: 1, text: "Uncaught" } } : {};
        return json({ id: m.id, result: { result: { type: "string", value: "ok" }, ...error } });
      }
      return json({ id: m.id, result: draws && m.sessionId === "s1" ? { result: { objectId: "o1" } } : {} });
    case "Runtime.callFunctionOn": {
      const [source, n] = m.params.arguments.map((a) => a.value);
      const reply = { id: m.id, result: { result: { value: drawn(source) } } };
      if (n !== 1 || (mode !== "draw-late" && mode !== "draw-silent")) return json(reply);
      if (mode === "draw-late") late = reply;
      return;
    }
    case "Runtime.terminateExecution":
      json({ id: m.id, result: {} });
      if (late) json(late);
      return;
    case "Target.closeTarget": {
      const { targetId } = m.params;
      const gone = (id) => json({ method: "Target.targetDestroyed", params: { targetId: id } });
      if (mode === "draw-early") gone(targetId);
      json({ id: m.id, result: { success: true } });
      if (mode === "draw-stuck") {
        json({ method: "Target.detachedFromTarget", params: { sessionId: "s1", targetId } });
        return gone("t9");
      }
      return draws && mode !== "draw-early" ? gone(targetId) : undefined;
    }
    case "Fetch.enable":
      json({ id: m.id, result: {} });
      if (mode === "bad-params")
        json({ method: "Fetch.requestPaused", sessionId: "s1", params: { requestId: 5, request: null } });
      return;
    case "Page.navigate":
      if (mode === "close-before-navigate") process.exit(0);
      json({
        id: m.id,
        result: {
          frameId: "f",
          ...idAt("navigate"),
          ...(mode === "navigate-error" ? { errorText: "net::ERR_FAILED" } : {}),
        },
      });
      if (mode.endsWith("-noload")) return;
      if (mode === "echo" || draws)
        return json({
          method: "Fetch.requestPaused",
          sessionId: m.sessionId,
          params: { requestId: "r1", request: { url: m.params.url }, resourceType: "Document" },
        });
      return json({ method: "Page.loadEventFired", sessionId: "s1", params: { timestamp: 1 } });
    case "Fetch.fulfillRequest":
      doc = m.params.body;
      json({ id: m.id, result: {} });
      return json({ method: "Page.loadEventFired", sessionId: m.sessionId, params: { timestamp: 1 } });
    case "Page.getLayoutMetrics":
      return json({ id: m.id, result: { cssContentSize: { width: 800, height: 100 } } });
    case "Page.getFrameTree": {
      if (mode === "page-silent") {
        // Tells the test (the file named by argv[3]) that it was asked: the wait that follows is for this answer.
        if (process.argv[3]) fs.writeFileSync(process.argv[3], "asked");
        return;
      }
      if (mode === "page-treeless") return json({ id: m.id, result: {} });
      // `page-other`: another document is there once the capture is made — until then, still the one opened. The frame
      // inside the page has the other id (never the page's own) and could not be opened (that is not the page's failure).
      const other = (mode === "page-other" || mode === "draw-other") && captured;
      const unreachable = { unreachableUrl: "https://artifact.invalid/" };
      const frame = {
        id: "f",
        ...(other ? { loaderId: "0THER" } : idAt("page")),
        ...(mode === "page-unreachable" ? unreachable : {}),
      };
      const inner = { id: "c", parentId: "f", loaderId: other ? DOC : "0THER", ...unreachable };
      return json({ id: m.id, result: { frameTree: { frame, childFrames: [{ frame: inner }] } } });
    }
    case "Page.captureScreenshot":
      captured = true;
      return json({ id: m.id, result: { data: doc } });
    case "Page.printToPDF":
      captured = true;
      return json({
        id: m.id,
        result: { data: mode === "echo" || draws ? doc : Buffer.from("%PDF-fake").toString("base64") },
      });
    case "Browser.close":
      json({ id: m.id, result: {} });
      // `ok-130`: a good render, then an exit code ≥ 126 of the browser's own (not a watchdog failure).
      // `ok-exit`: the same with $EXIT_CODE (a stand-in watchdog reporting a status).
      return setTimeout(
        () => process.exit(mode === "ok-130" ? 130 : mode === "ok-exit" ? Number(process.env.EXIT_CODE) : 0),
        10,
      );
    default:
      return json({ id: m.id, result: {} });
  }
}
