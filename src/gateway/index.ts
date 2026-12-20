/**
 * Barrel: the model gateway's public surface — the gateway factory, the provider-neutral
 * domain types, message helpers and the shared data shapes. The mock provider is the
 * separate `./gateway/mock` entry, which needs `node:http`.
 */

export {
  type PromptCacheMark,
  type PromptCacheMarksResult,
  resolvePromptCacheMarks,
} from "./adapters/anthropic/cache-marks.js";
export { assertModelsOnWire, createGateway } from "./create-gateway.js";
export { DEFAULT_ATTEMPT_CEILING_MS, DEFAULT_ATTEMPT_STALL_MS } from "./deadline.js";
export * from "./domain/index.js";
export { assistant, system, text, toolResult, user } from "./helpers/messages.js";
export { type ParsedToolArgs, parseToolCallArguments } from "./helpers/parse-tool-arguments.js";
export { splitOversizedText } from "./helpers/split-oversized-text.js";
export { StreamingJsonParser } from "./helpers/streaming-json-parser.js";
export { ToolCallPairing } from "./helpers/tool-call-pairing.js";
export type { Gateway } from "./ports/gateway.js";
export * from "./shapes/index.js";
