/**
 * What a model can take as media and how each wire format carries it. The provider facts behind it
 * are collected at
 * https://github.com/haowjy/meridian-flow-docs/blob/main/kb/wiki/agents/files-the-model-sees.md
 *
 * Two levels, because they change independently: the model says which kinds it takes
 * (`inputModalities`, copied from models.dev), how large a file its provider fetches by link
 * (`maxLinkBytes`) and its other limits (`mediaLimits`); the wire format says whether a link works per kind and where a tool result's
 * media goes. Two models of one provider can differ by wire (OpenAI Chat against Responses).
 * Placement is looked up by model, not wire alone: the Gemini wire keys it on the model's
 * `functionCallIds` (nested `functionResponse` parts need Gemini 3), and an OpenAI-compatible host
 * may or may not fetch image links. Nothing here reads a model id: the host sets each fact.
 */
import type { BuiltinAdapter, MediaLimits, MediaPart, ModelInfo } from "./types.js";

export type MediaKind = "image" | "pdf";

/**
 * What one PDF page costs a model, text and page image together: Anthropic measured 1,832 tokens
 * a page for short pages, and its docs give 1,500 to 3,000. The one figure for deciding whether a
 * PDF fits (`placeMedia`) and for pricing one in a context estimate.
 */
export const PDF_PAGE_TOKENS = 2_000;

/** The size of `sizeBytes` of media sent inline: base64 carries 3 bytes in 4 characters. */
export function inlineMediaBytes(sizeBytes: number): number {
  return Math.ceil(sizeBytes / 3) * 4;
}

/** The share of a model's context window a PDF may take as media, so the conversation still fits around it. */
const PDF_CONTEXT_SHARE = 0.5;

interface WireMedia {
  /** Whether the provider fetches a link for this kind; otherwise it takes bytes only. */
  link: Record<MediaKind, boolean>;
  /** The image types the wire accepts, from each provider's docs. */
  imageTypes: readonly string[];
  /** The image types the wire accepts inside a tool result, when narrower than `imageTypes`. */
  toolResultImageTypes?: readonly string[];
  /**
   * `inside`: in the tool result itself. `after`: in a user message right after the tool results.
   * `none`: the model can't take media in a tool result.
   */
  toolResult: (model: Pick<ModelInfo, "functionCallIds">) => "inside" | "after" | "none";
}

const OPENAI_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

const WIRES: Record<BuiltinAdapter, WireMedia> = {
  anthropic: {
    link: { image: true, pdf: true },
    imageTypes: ["image/jpeg", "image/png", "image/gif", "image/webp"],
    toolResult: () => "inside",
  },
  openai: {
    link: { image: true, pdf: true },
    imageTypes: OPENAI_IMAGE_TYPES,
    toolResult: () => "inside",
  },
  // Chat Completions has no file URL on a `file` part, so a PDF is bytes only; whether a host
  // fetches image links is its own fact (`ModelInfo.imageLinks`).
  "openai-compatible": {
    link: { image: false, pdf: false },
    imageTypes: OPENAI_IMAGE_TYPES,
    toolResult: () => "after",
  },
  // `functionResponse.parts` needs Gemini 3 (`ModelInfo.functionCallIds`); any other model can't take media there.
  gemini: {
    link: { image: true, pdf: true },
    imageTypes: ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"],
    // Google lists only these inside a function response.
    toolResultImageTypes: ["image/png", "image/jpeg", "image/webp"],
    toolResult: (model) => (model.functionCallIds ? "inside" : "none"),
  },
};

export function mediaKind(mediaType: string): MediaKind | null {
  if (mediaType.startsWith("image/")) return "image";
  return mediaType === "application/pdf" ? "pdf" : null;
}

type MediaModel = Pick<ModelInfo, "wire" | "imageLinks">;

function linksWork(model: MediaModel, kind: MediaKind): boolean {
  return WIRES[model.wire].link[kind] || (kind === "image" && model.imageLinks === true);
}

/** Whether the wire accepts this file type at all (an image type outside its table is refused). */
function wireAccepts(wire: BuiltinAdapter, kind: MediaKind, mediaType: string): boolean {
  return kind === "pdf" || WIRES[wire].imageTypes.includes(mediaType);
}

/** Whether a PDF of this many pages fits a share of the model's window. */
function pdfFits(model: Pick<ModelInfo, "contextWindow">, pages: number): boolean {
  return pages * PDF_PAGE_TOKENS <= model.contextWindow * PDF_CONTEXT_SHARE;
}

export type MediaPlacement =
  | { transport: "link" | "bytes"; toolResult: "inside" | "after" | "none" }
  | { transport: "none" };

interface MediaFile {
  mediaType: string;
  sizeBytes?: number;
  pages?: number;
  inToolResult?: true;
  /** An image's longer side in pixels, when known. */
  longSide?: number;
}

type PlacementModel = Pick<
  ModelInfo,
  | "wire"
  | "inputModalities"
  | "maxLinkBytes"
  | "mediaLimits"
  | "imageLinks"
  | "contextWindow"
  | "functionCallIds"
>;

function imageFits(
  limits: MediaLimits | undefined,
  media: MediaFile,
  requestImages: number,
): boolean {
  if (!limits) return true;
  const { sizeBytes, longSide } = media;
  if (
    limits.maxImageBytes !== undefined &&
    sizeBytes !== undefined &&
    sizeBytes > limits.maxImageBytes
  )
    return false;
  if (limits.maxSide !== undefined && longSide !== undefined && longSide > limits.maxSide)
    return false;
  const { manyImages } = limits;
  if (manyImages && requestImages > manyImages.above)
    return longSide !== undefined && longSide <= manyImages.maxSide;
  return true;
}

/**
 * How to send a file of this type (and size, when known) to this model: as a link, as bytes, or
 * not at all. `none` covers unsupported media types, files over the provider's link limit,
 * PDFs whose page count is too high for the model's context window, and images that break a
 * size or dimension limit. The many-image rule (`mediaLimits.manyImages`) needs a known
 * long side when `requestImages` exceeds its threshold. With `inToolResult` set, a model
 * that can't take the file in a tool result also answers `none`.
 * The wire decides whether a link works, so this never answers
 * `bytes` for a file a link could carry. `toolResult` says where a tool result's media go
 * (`none`: nowhere, for a model that takes media only in a user message). `fitMedia` is the
 * one to call for a request: it judges the files together.
 */
export function placeMedia(
  model: PlacementModel,
  media: MediaFile & {
    /** How many images the request will carry, this one included. */
    requestImages?: number;
  },
): MediaPlacement {
  const kind = mediaKind(media.mediaType);
  if (kind === null || !model.inputModalities.includes(kind)) return { transport: "none" };
  if (!wireAccepts(model.wire, kind, media.mediaType)) return { transport: "none" };
  if (kind === "pdf" && media.pages !== undefined && !pdfFits(model, media.pages))
    return { transport: "none" };
  if (kind === "image" && !imageFits(model.mediaLimits, media, media.requestImages ?? 0))
    return { transport: "none" };
  const inToolResultTypes = WIRES[model.wire].toolResultImageTypes;
  if (
    media.inToolResult &&
    kind === "image" &&
    inToolResultTypes?.includes(media.mediaType) === false
  )
    return { transport: "none" };
  const toolResult = WIRES[model.wire].toolResult(model);
  if (toolResult === "none" && media.inToolResult) return { transport: "none" };
  if (!linksWork(model, kind)) return { transport: "bytes", toolResult };
  const { maxLinkBytes } = model;
  if (maxLinkBytes !== undefined && media.sizeBytes !== undefined && media.sizeBytes > maxLinkBytes)
    return { transport: "none" };
  return { transport: "link", toolResult };
}

/** A file a request may carry, with the smaller stand-in the caller can send in its place (an image's preview). */
export interface MediaCandidate extends MediaFile {
  preview?: { mediaType: string; sizeBytes: number; longSide?: number };
}

export type MediaChoice =
  | {
      send: "original" | "preview";
      transport: "link" | "bytes";
      toolResult: "inside" | "after" | "none";
      /** Bytes of the file sent. */
      sizeBytes: number;
    }
  | { send: "none" };

export interface MediaFit {
  /** One per candidate, in order. */
  choices: MediaChoice[];
  /**
   * Whether what is sent stays within the model's per-request limits (and the caller's
   * `inlineBytes`), and no image is refused only for the many-image rule (fewer images would lift it).
   */
  fits: boolean;
}

/**
 * Whether this set of files fits one request to this model, and what to send for each: the
 * original, the preview, or nothing. A file over a per-file limit goes as its preview when it has
 * one; so does a file that would go inline (a provider takes bytes at base64 size, and a preview is
 * smaller). `fits` judges what is sent against `mediaLimits.maxImages`, `maxTotalImageBytes` and
 * the inline bytes against the request size: `maxRequestBytes` less `textBytes` (the request's
 * non-media bytes, asked for only when some file goes inline), or, when the provider documents none, `inlineBytes` (the caller's own bound,
 * for server memory and request size). `share` (default 1) is the part of each of those the set
 * may use. A file that breaks a request limit on its own (`maxTotalImageBytes`, the inline bytes) is
 * refused, since no set it joins can fit; the caller never has to drop other files for it.
 * The many-image rule counts image candidates that pass placement with the count set to zero
 * (as an original or a preview).
 */
export function fitMedia(
  model: PlacementModel,
  candidates: readonly MediaCandidate[],
  options: { textBytes?: () => number; inlineBytes?: number; share?: number } = {},
): MediaFit {
  const place = (file: MediaFile, requestImages: number) =>
    placeMedia(model, { ...file, requestImages });
  const standIn = ({ preview, inToolResult }: MediaCandidate): MediaFile | null =>
    preview
      ? {
          mediaType: preview.mediaType,
          sizeBytes: preview.sizeBytes,
          ...(preview.longSide === undefined ? {} : { longSide: preview.longSide }),
          ...(inToolResult ? { inToolResult } : {}),
        }
      : null;
  const isImage = (file: MediaFile) => mediaKind(file.mediaType) === "image";
  const takes = (file: MediaFile | null) => file !== null && place(file, 0).transport !== "none";
  const requestImages = candidates.filter(
    (candidate) => isImage(candidate) && (takes(candidate) || takes(standIn(candidate))),
  ).length;

  const share = options.share ?? 1;
  const limits = model.mediaLimits;
  let inlineLimitMemo: number | undefined | null = null;
  const inlineLimit = () =>
    (inlineLimitMemo ??=
      limits?.maxRequestBytes === undefined
        ? options.inlineBytes
        : Math.max(0, limits.maxRequestBytes - (options.textBytes?.() ?? 0)));
  const within = (used: number, limit: number | undefined, part = 1) =>
    limit === undefined || used <= limit * part;
  /** Whether a file sent alone would break a request-level limit: no set it joins can fit. */
  const breaksAlone = (media: MediaFile, placement: { transport: "link" | "bytes" }) =>
    (isImage(media) && !within(media.sizeBytes ?? 0, limits?.maxTotalImageBytes)) ||
    (placement.transport === "bytes" &&
      !within(inlineMediaBytes(media.sizeBytes ?? 0), inlineLimit()));

  let refusedByCount = false;
  const choices = candidates.map((candidate): MediaChoice => {
    const original = place(candidate, requestImages);
    const file = standIn(candidate);
    const preview = file && place(file, requestImages);
    if (file && preview && preview.transport !== "none" && original.transport !== "link") {
      if (!breaksAlone(file, preview))
        return { send: "preview", ...preview, sizeBytes: file.sizeBytes as number };
    }
    if (original.transport === "none") {
      // Only the many-image rule can turn a file that fits at count zero into a refusal.
      if (limits?.manyImages && takes(candidate)) refusedByCount = true;
      return { send: "none" };
    }
    if (!breaksAlone(candidate, original)) {
      return { send: "original", ...original, sizeBytes: candidate.sizeBytes ?? 0 };
    }
    if (file && preview && preview.transport !== "none" && !breaksAlone(file, preview))
      return { send: "preview", ...preview, sizeBytes: file.sizeBytes as number };
    return { send: "none" };
  });

  let images = 0;
  let imageBytes = 0;
  let inline = 0;
  candidates.forEach((candidate, index) => {
    const choice = choices[index] as MediaChoice;
    if (choice.send === "none") return;
    if (isImage(candidate)) {
      images += 1;
      imageBytes += choice.sizeBytes;
    }
    if (choice.transport === "bytes") inline += inlineMediaBytes(choice.sizeBytes);
  });
  return {
    choices,
    fits:
      !refusedByCount &&
      within(images, limits?.maxImages, share) &&
      within(imageBytes, limits?.maxTotalImageBytes, share) &&
      (inline === 0 || within(inline, inlineLimit(), share)),
  };
}

export type WireMediaSource =
  | { kind: MediaKind; url: string }
  | { kind: MediaKind; data: string; mediaType: string; filename?: string };

/**
 * The part as a wire can carry it, or an error: a mapper never downloads a link, so a source
 * the wire can't take stops the request. A PDF sent as bytes always has a filename (OpenAI
 * requires one); one sent by link needs none.
 */
export function wireMediaSource(model: MediaModel, part: MediaPart): WireMediaSource {
  const kind = mediaKind(part.mediaType);
  if (kind === null || !wireAccepts(model.wire, kind, part.mediaType)) {
    throw new Error(`${model.wire} cannot carry media of type ${part.mediaType}`);
  }
  const { source } = part;
  if ("reference" in source) {
    throw new Error(
      `${model.wire} does not send provider file references (${source.reference.provider})`,
    );
  }
  if ("data" in source) {
    return {
      kind,
      data: source.data,
      mediaType: part.mediaType,
      ...(kind === "pdf" ? { filename: part.filename ?? "document.pdf" } : {}),
    };
  }
  if (!source.url.startsWith("https://")) {
    throw new Error("A media link must be an https URL; send bytes in `data`, not a data URL");
  }
  if (!linksWork(model, kind)) {
    throw new Error(`${model.wire} takes ${kind} media as bytes only, not by link`);
  }
  return { kind, url: source.url };
}
