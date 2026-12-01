import type { Response } from "undici";

export const TEXT_LIMIT = 10 * 1024 * 1024;
const FILE_LIMIT = 50 * 1024 * 1024;
const SNIFF_BYTES = 1024;

export class BodyTooLargeError extends Error {}

export async function readBytes(
  response: Response,
  limitFor: (prefix: Uint8Array) => number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) return new Uint8Array();
  const stream = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const prefix = new Uint8Array(SNIFF_BYTES);
  const declaredLength = Number(response.headers.get("content-length"));
  let size = 0;
  let limit: number | undefined;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) {
        finished = true;
        limit ??= limitFor(prefix.subarray(0, size));
        if (size > limit) throw new BodyTooLargeError();
        break;
      }
      if (size < SNIFF_BYTES) prefix.set(value.subarray(0, SNIFF_BYTES - size), size);
      size += value.byteLength;
      if (size >= SNIFF_BYTES) limit ??= limitFor(prefix);
      if (limit !== undefined && (size > limit || declaredLength > limit)) {
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    if (!finished) await stream.cancel().catch(() => {});
    stream.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type Media = { kind: "file" | "html" | "markdown" | "text" | "unsupported"; mediaType: string };

function rasterOrPdf(bytes: Uint8Array): string | undefined {
  const prefix = (...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  if (prefix(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (prefix(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (prefix(0x49, 0x49, 0x2a, 0) || prefix(0x4d, 0x4d, 0, 0x2a)) return "image/tiff";
  if (ascii(0, 2) === "BM" && bytes.length >= 14) return "image/bmp";
  if (ascii(4, 4) === "ftyp") {
    const brands = [ascii(8, 4)];
    const boxEnd = Math.min(
      bytes.length,
      new DataView(bytes.buffer, bytes.byteOffset).getUint32(0),
    );
    for (let i = 16; i + 4 <= boxEnd; i += 4) brands.push(ascii(i, 4));
    if (brands.some((brand) => ["avif", "avis"].includes(brand))) return "image/avif";
    if (brands.some((brand) => ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)))
      return "image/heic";
  }
}

export function sniffMedia(prefix: Uint8Array, contentType: string): Media {
  const binary = rasterOrPdf(prefix);
  if (binary) return { kind: "file", mediaType: binary };

  const text = new TextDecoder()
    .decode(prefix)
    .replace(/^\s*(?:(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->)\s*)*/i, "");
  if (contentType === "image/svg+xml" || /^<svg[\s/>]/i.test(text)) {
    return { kind: "unsupported", mediaType: "image/svg+xml" };
  }
  if (contentType === "text/markdown") return { kind: "markdown", mediaType: contentType };
  if (
    contentType === "text/html" ||
    contentType === "application/xhtml+xml" ||
    /^(?:<!doctype\s+html\b|<(?:html|head|body|title|main|article|div)[\s/>])/i.test(text)
  ) {
    return { kind: "html", mediaType: "text/html" };
  }
  if (
    contentType.startsWith("text/") ||
    /^(?:application\/(?:json|xml)|.+\+(?:json|xml))$/.test(contentType)
  ) {
    return { kind: "text", mediaType: contentType };
  }
  return { kind: "unsupported", mediaType: contentType || "application/octet-stream" };
}

export async function readMedia(response: Response) {
  const contentType =
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const bytes = await readBytes(response, (prefix) =>
    sniffMedia(prefix, contentType).kind === "file" ? FILE_LIMIT : TEXT_LIMIT,
  );
  return { ...sniffMedia(bytes.subarray(0, SNIFF_BYTES), contentType), bytes };
}
