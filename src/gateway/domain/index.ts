/**
 * Barrel: re-exports the gateway's canonical domain types.
 *
 * Consumer modules import `from "./domain/index.js"` (aliased via
 * `"../domain/index.js"` from deeper modules) and get the full type-only
 * contract without reaching into individual files.
 */

export {
  fitMedia,
  inlineMediaBytes,
  type MediaCandidate,
  type MediaChoice,
  type MediaFit,
  type MediaKind,
  type MediaPlacement,
  type MediaRefusal,
  mediaKind,
  PDF_PAGE_TOKENS,
  placeMedia,
} from "./media.js";
export * from "./resolve-call.js";
export * from "./types.js";
