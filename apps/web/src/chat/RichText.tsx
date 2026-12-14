import { Component, lazy, Suspense, type ReactNode } from "react";
import type { MarkdownCite } from "./Markdown.js";

/**
 * Markdown text with the renderer (KaTeX, highlighter) loaded as a separate chunk: the app shell stays small,
 * and until the chunk has loaded the text shows as plain text. If loading fails (offline, a deploy replaced the
 * chunk) the text stays readable as plain text with a "다시 시도" button; a retry loads the chunk afresh for
 * every reply that failed.
 */
const load = () => import("./Markdown.js");
let Markdown = lazy(load);
const waiting = new Set<() => void>();
function retry() {
  Markdown = lazy(load); // a rejected lazy() stays rejected: start over with a new one
  for (const reset of [...waiting]) reset();
}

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
  static getDerivedStateFromError() {
    return { failed: true };
  }
  private reset = () => this.setState({ failed: false });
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
            <button type="button" className="small" onClick={retry}>
              다시 시도
            </button>
          </div>
        </>
      );
    const Md = Markdown;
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
