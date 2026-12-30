/**
 * The adversarial-review workflow's content-mode persona preamble, shared with
 * the daemon's content review so both give a reviewer the same instruction.
 */
export const CONTENT_MODE_REVIEW_PREAMBLE = `**Content-mode review** — The target below is a prose document, not a code diff.
The DOCUMENT'S structure (numbering, evidence schema, scope, time anchors, prose
quality) is **out of scope** for this review. Your job is to engage with the
underlying problems the document describes, through your persona lens. If the
document lists problems, evaluate which are real and how to prioritize them.
If the document proposes a direction, evaluate that direction. Critique the
substance, not the document.

`;
