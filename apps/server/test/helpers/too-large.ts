/**
 * What the model is told of a call that was too large (#569, C6 and C7), word for word as it was agreed. Written out
 * here, not taken from the code: the text that reaches the model is held to these.
 */
export const CALL_TOO_LARGE = {
  error: "too_large",
  hint: "Nothing was run or saved: the whole call was over 1 MB (about 340,000 Korean characters). Do not send it again as it is: make it smaller (fewer or shorter slides, blocks, rows or text; an artifact holds at most 512 KB, about 170,000 Korean characters), or tell the user it is too long for one call.",
};
export const ARTIFACT_TOO_LARGE = {
  error: "artifact_too_large",
  hint: "Nothing was saved (an artifact being changed stays as it was): as stored, the content is over 512 KB (about 170,000 Korean characters). Do not send it again as it is: make it smaller (shorter text, fewer rows, fewer or shorter slides), or tell the user it is too long.",
};
/** Words of both hints: registered as a (made-up) secret, neither may be sent with them. */
export const HINT_WORDS = "Do not send it again as it is: make it smaller";
