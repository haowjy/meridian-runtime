/**
 * Barrel: re-exports the gateway's canonical domain types.
 *
 * Consumer modules import `from "./domain/index.js"` (aliased via
 * `"../domain/index.js"` from deeper modules) and get the full type-only
 * contract without reaching into individual files.
 */

export {
  type CompactionPolicy,
  type CompactionTrigger,
  hardFitLimitTokens,
  outputReserveTokens,
  type ResolveCompactionTriggerInput,
  resolveCompactionTrigger,
} from "./compaction-trigger.js";
export {
  fitMedia,
  inlineMediaBytes,
  type MediaCandidate,
  type MediaChoice,
  type MediaFit,
  type MediaKind,
  type MediaPlacement,
  mediaKind,
  PDF_PAGE_TOKENS,
  placeMedia,
} from "./media.js";
export * from "./resolve-call.js";
export {
  BYTES_PER_TOKEN,
  CJK_CODE_POINT_TOKEN_RATES,
  estimateModelJsonTokens,
  estimateModelPartTokens,
  estimateRequestTokens,
  FILE_PART_TOKEN_ESTIMATE,
  IMAGE_PART_TOKEN_ESTIMATE,
} from "./token-estimate.js";
export * from "./types.js";
