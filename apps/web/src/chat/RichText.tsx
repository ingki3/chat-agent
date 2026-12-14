import { Component, lazy, Suspense, type ReactNode } from "react";
import type { MarkdownCite } from "./Markdown.js";

/**
 * Markdown text with the renderer (KaTeX, highlighter) loaded as a separate chunk: the app shell stays small,
 * and until the chunk has loaded the text shows as plain text. If loading fails (offline, a deploy replaced the
 * chunk) the text stays readable as plain text with a "다시 시도" button; a retry loads the chunk afresh for
 * every reply that failed.
 *
 * The chunk is asked for once per try, by whoever needs it first — an answer drawn, or the chat screen before it
 * draws its first answers (`loadRenderer`, #358) — and all of them wait for that one request. A try that failed stays
 * failed for all of them until 다시 시도 starts the next: asked again on its own while the chunk still fails, its
 * script would be fetched without its stylesheet (the loader asks for that once) and stay failed for the page, leaving
 * 다시 시도 nothing to load (e2e `chat.spec.ts` "markdown chunk"). Once it is here, text drawn from then on is drawn by
 * it at once: a `lazy` component met for the first time can suspend even when its module is already loaded, and its
 * plain fallback would be replaced a moment later (the thread moving under the reader).
 */
type MarkdownModule = typeof import("./Markdown.js");
/** This try's request (null: none yet, or 다시 시도 has started the next). */
let pending: Promise<MarkdownModule> | null = null;
let Loaded: MarkdownModule["default"] | null = null;
const load = () =>
  (pending ??= import("./Markdown.js").then((m) => {
    Loaded = m.default;
    return m;
  }));
let Markdown = lazy(load);
const waiting = new Set<() => void>();
/** 다시 시도: the next try — the chunk asked for afresh, every reply that failed drawn again. */
export function retryRenderer() {
  pending = null;
  Markdown = lazy(load); // a rejected lazy() stays rejected: start over with a new one
  for (const reset of [...waiting]) reset();
}

/** Starts loading the renderer (the answers' own request — one per try): settles once it is here or could not come. */
export const loadRenderer = (): Promise<void> =>
  load().then(
    () => undefined,
    () => undefined,
  );

/** The renderer is here: text drawn from now on is drawn by it at once. */
export const rendererLoaded = () => Loaded !== null;

/**
 * Text shown as written — no markdown, links or HTML, line breaks kept (`.md.plain`): the fallback below, and a text
 * part marked `plain` (#242).
 */
export const PlainText = ({ text }: { text: string }) => <div className="md plain">{text}</div>;

type Props = {
  text: string;
  cite?: MarkdownCite | undefined;
  offset?: number | undefined;
  visual?: boolean | undefined;
  live?: boolean | undefined;
};

class Boundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };
  /** What draws the text — chosen when it is first drawn, never changed while it is (nothing drawn is mounted again). */
  private Md: MarkdownModule["default"] | typeof Markdown = Loaded ?? Markdown;
  static getDerivedStateFromError() {
    return { failed: true };
  }
  private reset = () => {
    if (!this.state.failed) return;
    this.Md = Loaded ?? Markdown;
    this.setState({ failed: false });
  };
  override componentDidMount() {
    waiting.add(this.reset);
  }
  override componentWillUnmount() {
    waiting.delete(this.reset);
  }
  override render(): ReactNode {
    const { text } = this.props;
    if (this.state.failed)
      return (
        <>
          <PlainText text={text} />
          <div className="notice warn fx small" role="status">
            <span>서식을 불러오지 못해 글자만 보여드려요.</span>
            <button type="button" className="small" onClick={retryRenderer}>
              다시 시도
            </button>
          </div>
        </>
      );
    const Md = this.Md;
    return (
      <Suspense fallback={<PlainText text={text} />}>
        <Md
          text={text}
          {...(this.props.cite ? { cite: this.props.cite } : {})}
          {...(this.props.offset ? { offset: this.props.offset } : {})}
          visual={!!this.props.visual}
          live={!!this.props.live}
        />
      </Suspense>
    );
  }
}

/**
 * `cite`: the citation markers of a finished answer (#25), drawn as citation buttons, and its paragraphs without a
 * citation marked (#202). `offset`: where this text starts in the answer text (the note's ranges point into it).
 * `visual` (#265): charts, cards and callouts are drawn — an assistant's answer and a markdown artifact only (R7);
 * `live`: the text is the growing end of a reply being written (R5).
 */
export function RichText({ text, cite, offset, visual, live }: Props) {
  return <Boundary text={text} cite={cite} offset={offset} visual={visual} live={live} />;
}
