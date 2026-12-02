import { describe, expect, it } from "vitest";
import { PDF_PAGE_TOKENS } from "./media.js";
import {
  estimateModelJsonTokens,
  estimateModelPartTokens,
  estimateRequestTokens,
  FILE_PART_TOKEN_ESTIMATE,
  IMAGE_PART_TOKEN_ESTIMATE,
} from "./token-estimate.js";

describe("token-estimate", () => {
  it("prices CJK scripts per tokenizer family and bills images/PDFs by fixed allowances", () => {
    expect(estimateModelJsonTokens("汉字".repeat(100), "deepseek")).toBeLessThan(
      estimateModelJsonTokens("汉字".repeat(100), "anthropic"),
    );

    const imagePart = {
      type: "media",
      mediaType: "image/png",
      source: { kind: "bytes", data: "A".repeat(100_000) },
    };
    const imageTokens = estimateModelPartTokens(imagePart, "anthropic");
    expect(imageTokens).toBeGreaterThanOrEqual(IMAGE_PART_TOKEN_ESTIMATE);
    expect(imageTokens).toBeLessThan(IMAGE_PART_TOKEN_ESTIMATE + 200);

    const pdfPart = {
      type: "media",
      mediaType: "application/pdf",
      pageCount: 4,
      source: { kind: "bytes", data: "B".repeat(100_000) },
    };
    const pdfTokens = estimateModelPartTokens(pdfPart, "o200k");
    expect(pdfTokens).toBeGreaterThanOrEqual(4 * PDF_PAGE_TOKENS);
    expect(pdfTokens).toBeLessThan(4 * PDF_PAGE_TOKENS + 200);

    const unknownFilePart = {
      type: "media",
      mediaType: "application/pdf",
      source: { kind: "url", url: "https://example.com/big.pdf" },
    };
    expect(estimateModelPartTokens(unknownFilePart, "gemini")).toBeGreaterThanOrEqual(
      FILE_PART_TOKEN_ESTIMATE,
    );
  });

  it("anchors request estimates to the last provider baseline and adds only newly appended messages", () => {
    const request = {
      messages: [
        { role: "user" as const, content: [{ type: "text" as const, text: "A".repeat(10_000) }] },
        { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] },
        { role: "user" as const, content: [{ type: "text" as const, text: "next step" }] },
      ],
      tools: [],
    };
    const unanchored = estimateRequestTokens({ tokenizer: "o200k", request, baseline: null });
    const anchored = estimateRequestTokens({
      tokenizer: "o200k",
      request,
      baseline: { inputTokens: 2_500, messageCount: 2 },
    });
    expect(anchored).toBeGreaterThan(2_500);
    expect(anchored).toBeLessThan(2_600);
    expect(unanchored).toBeGreaterThan(3_300);
  });
});
