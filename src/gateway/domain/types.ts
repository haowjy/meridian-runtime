/**
 * The gateway's canonical types (the public API): the provider-neutral request,
 * result, stream-event, message, tool, and capability shapes. The vocabulary
 * every adapter maps its provider SDK to and from; depends on nothing provider-specific.
 *
 * Why this boundary exists (see the gateway's AGENTS.md): provider-specific types stay inside
 * adapter directories so a host never imports `openai` or `@anthropic-ai/sdk` to use the gateway.
 * Every adapter translates to and from these types at the adapter boundary.
 *
 * Key design invariants:
 * - JSON-natural: every field must survive `JSON.parse(JSON.stringify(x))`.
 *   No `Date`, `BigInt`, brand types, or instance objects.
 * - Provider-specific metadata goes in `providerOptions`, never in top-level fields.
 * - `partIndex` on stream deltas is the provider's content-block/output-item position
 *   index (Anthropic block `index`, OpenAI Responses `output_index`, OpenAI-Chat
 *   `tool_calls[].index`), used by adapters to reconstruct source order.
 * - `GenerateRequest.promptCacheKey` is canonical prompt-cache *intent*, not
 *   provider syntax, so it stays top-level (never nested in `providerOptions`):
 *   the caller knows a conversation's stable key but has no opinion on TTL or wire
 *   shape. Each adapter decides whether to forward it (a `prompt_cache_key`
 *   routing hint, or nothing). Cache breakpoints are not part of the request:
 *   the Anthropic adapter places them on the wire blocks itself.
 */
import type { ProviderErrorResponse, Usage } from "../shapes/index.js";

export type ProviderOptions = Record<string, Record<string, unknown>>;

/** Tokenizer family used for conservative model-input estimation. */
export type TokenizerFamily = "anthropic" | "o200k" | "gemini" | "deepseek";

/** What a model reads as input, in the models.dev vocabulary. */
export type InputModality = "text" | "image" | "pdf" | "audio" | "video";

/** A model's provider cache behavior and its best-known retention window. */
export interface PromptCacheDescriptor {
  kind: "explicit" | "automatic";
  /** Lifetime in seconds of a short-retention request; null means the provider documents none. */
  shortTtlSeconds: number | null;
  /** Lifetime of a long-retention request; equals `shortTtlSeconds` when the provider offers one lifetime. */
  longTtlSeconds: number | null;
}

/**
 * Which cache lifetime a request wants: `long` for a conversation the caller keeps extending,
 * `short` for a call re-read only within minutes, and `none` for a one-shot call nothing reads
 * again (a summary): no cache mark is sent, and Gemini models that bill cache writes are told not
 * to write.
 */
export type PromptCacheRetention = "none" | "short" | "long";

/** The TTL a request with this retention gets from a model, for adapters and warm/cold prediction. */
export function resolvePromptCacheTtlSeconds(
  cache: PromptCacheDescriptor,
  retention: PromptCacheRetention,
): number | null {
  if (retention === "none") return null;
  return retention === "long" ? cache.longTtlSeconds : cache.shortTtlSeconds;
}

/**
 * A model's reasoning levels, copied from its row (models.dev `reasoning_options`), lowest
 * first. A host's own ladder (`GatewayConfig.reasoningLevels`) says what the names mean.
 */
export interface ReasoningSupport {
  /** The levels the model accepts. `none` means it can switch reasoning off. */
  efforts: readonly string[];
  /** Use budget-based thinking on the Anthropic wire instead of adaptive thinking (at least 1,024, below maxOutputTokens). */
  anthropicThinkingBudgetTokens?: number;
  /**
   * The model reasons unless switched off, so the Anthropic adapter must repair a replayed
   * tool-use turn that lost its thinking block. Declared, not inferred from `efforts`:
   * a model can list `none` and still not think by default.
   */
  thinksByDefault?: true;
}

/** What a provider accepts as media, each limit set only where the provider documents it. */
export interface MediaLimits {
  /** Largest image file, in bytes of the file itself (a provider's base64 limit divided by 4/3). */
  maxImageBytes?: number;
  /** Longest side of any image, in pixels. */
  maxSide?: number;
  /** Most images in one request, counting every image resent from earlier turns. */
  maxImages?: number;
  /** Most bytes of image files in one request, whether sent inline or by link. */
  maxTotalImageBytes?: number;
  /** Largest request body in bytes; media sent inline counts at its base64 size (`inlineMediaBytes`), a link not at all. */
  maxRequestBytes?: number;
  /** A request with more than `above` images takes only images at most `maxSide` px on the longer side. */
  manyImages?: { above: number; maxSide: number };
}

/**
 * Static model metadata registered per provider. `provider` is the id of the
 * ProviderConfig that declares the model.
 */
export interface ModelInfo {
  /** The serving provider's adapter, which decides how media is placed and whether a link works. Set by the gateway. */
  wire: BuiltinAdapter;
  reasoning: ReasoningSupport;
  /** The serving provider wants Anthropic's tool-schema projection (`anthropicToolSchema`); others get the schema as given. */
  projectToolSchema?: true;
  /** Whole-request input repricing threshold, if the model has one. */
  inputTierTokens?: number;
  /** Underlying tokenizer family. */
  tokenizer: TokenizerFamily;
  id: string;
  /** The id the provider's API knows the model by, when it differs from `id`. The wire carries it; events, results and errors carry `id`. */
  providerModelId?: string;
  provider: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  promptCache: PromptCacheDescriptor;
  /**
   * True or omitted when the wire sends effort in the cached prefix, including Anthropic's
   * top-level `output_config.effort`. False only when the model's endpoint applies effort
   * outside the cached prefix.
   */
  effortInvalidatesCache?: boolean;
  /** Input kinds the model takes, copied from models.dev `modalities.input`. */
  inputModalities: readonly InputModality[];
  /** Largest file in bytes its provider fetches by link, where the provider documents one. */
  maxLinkBytes?: number;
  /** What its provider accepts in one request, where documented (`placeMedia` applies them). */
  mediaLimits?: MediaLimits;
  /**
   * Function calls carry ids their results pair with, and on Gemini their responses may hold media.
   * Unset: pairing by name and order, no media in a Gemini function response.
   */
  functionCallIds?: true;
  /** The serving host fetches image links on a wire that doesn't by default (`ProviderConfig.imageLinks`). Set by the gateway. */
  imageLinks?: true;
  /**
   * Static top-level JSON fields added to this model's request body, such as a host's routing
   * preferences. Only the `openai-compatible` adapter sends them; the others ignore this.
   * `model`, `messages`, `tools`, `reasoning_effort`, `stream` and `stream_options` here have no
   * effect: the gateway always sets or omits them itself. `max_tokens` and the
   * `ProviderConfig.promptCacheKeyField` field apply only when the request gives no
   * `maxOutputTokens` or `promptCacheKey`.
   */
  extraBody?: Record<string, unknown>;
}

/** A model as configured on a provider; the gateway adds the provider's wire format and link setting. */
export type ProviderModel = Omit<ModelInfo, "wire" | "imageLinks">;

/**
 * Canonical content part — the building block of every gateway Message.
 *
 * Each variant corresponds to one provider concept:
 * - TextPart: Anthropic `text` block, OpenAI Responses `output_text` item,
 *   OpenAI-Chat `delta.content`.
 * - MediaPart: an image or PDF: Anthropic `image`/`document` block, OpenAI
 *   `input_image`/`input_file` or Chat `image_url`/`file`, Gemini `fileData`/`inlineData`. Allowed in a user message and
 *   inside a tool result, never in an assistant message.
 * - ReasoningPart: Anthropic `thinking` / OpenAI `reasoning` items.
 *   Provider metadata (signature, encrypted_content) lives in providerOptions.
 * - ToolUsePart: Anthropic `tool_use` / OpenAI `function_call` items.
 *   `toolCallId` is the provider call identifier used by tool_result to correlate.
 * - ToolResultPart: the output of a tool execution. `isError` flags tool failures
 *   so the provider knows to retry or report the error.
 */

export interface TextPart {
  type: "text";
  text: string;
  providerOptions?: ProviderOptions;
}

/**
 * A file the model reads. `mediaType` is required, never guessed from a URL. A link is `https`
 * (a data URL is refused); bytes go in `data` as base64. A `reference` is a provider's own file
 * id, sent only to the provider that issued it; no mapper sends one yet.
 */
export interface MediaPart {
  type: "media";
  mediaType: string;
  filename?: string;
  /** A PDF's page count. No adapter sends it; callers use it to estimate what the part costs. */
  pageCount?: number;
  source: { url: string } | { data: string } | { reference: { provider: string; id: string } };
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  providerOptions?: ProviderOptions;
}

export interface ToolUsePart {
  type: "tool_use";
  toolCallId: string;
  toolName: string;
  /**
   * Parsed tool-call input. When `inputParseError` is present, this is `{}`
   * because the provider emitted tool-call JSON that could not be parsed or
   * repaired; downstream must surface a model-facing parse error rather than
   * dispatching the tool.
   */
  input: Record<string, unknown>;
  inputParseError?: { raw: string; message: string };
  providerOptions?: ProviderOptions;
}

export interface ToolResultPart {
  type: "tool_result";
  toolCallId: string;
  content: Array<TextPart | MediaPart>;
  isError?: boolean;
  providerOptions?: ProviderOptions;
}

export type ContentPart = TextPart | MediaPart | ReasoningPart | ToolUsePart | ToolResultPart;

/**
 * A canonical chat message — maps directly to Anthropic Messages and OpenAI
 * Chat/Responses message shapes. The `tool` role carries tool_result parts
 * back to the provider after execution.
 */
export type Message =
  | { role: "system" | "user"; content: Array<TextPart | MediaPart> }
  | { role: "tool"; content: ToolResultPart[] }
  | { role: "assistant"; content: AssistantContentPart[] };

/** What a model produces. No provider takes media in an assistant turn, so the type has none. */
export type AssistantContentPart = TextPart | ReasoningPart | ToolUsePart;

/**
 * A tool the caller executes, with a JSON Schema input signature. The request carries these as
 * the tool definitions, and the adapter translates them into the provider's tool schema format.
 */
export interface Tool {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The unified request shape that every adapter translates into its provider SDK call.
 *
 * Routing: `resolveRoute` in routing.ts picks the provider that declares the
 * requested model in its config.
 *
 * Cancellation: the `signal` AbortSignal is propagated through the adapter chain
 * and into the provider SDK call. The deadline helper in deadline.ts derives a
 * per-attempt sub-signal from it, so a killed attempt still respects the parent
 * signal for full-request cancellation.
 */
export interface GenerateRequest {
  model?: string;
  messages: Message[];
  tools?: Tool[];
  /** Per-call output token limit; omitted calls keep their previous provider defaults. */
  maxOutputTokens?: number;
  /** A level name (`GatewayConfig.reasoningLevels`); absent means the model's own default. See `resolveReasoning`. */
  reasoning?: string;
  signal?: AbortSignal;
  /**
   * Stable cache-routing key for one conversation (opaque, not a secret): unlike
   * `correlation` below, adapters MAY map this into the provider request —
   * e.g. OpenAI Responses `prompt_cache_key`, which improves cache-affinity
   * routing for automatic caching. Anthropic has no equivalent concept and
   * ignores it.
   */
  promptCacheKey?: string;
  /** Cache lifetime wanted; keep it the same for every call of one conversation (`none` for one-shot calls nothing re-reads) so the cached prefix never changes. */
  promptCacheRetention: PromptCacheRetention;
  /**
   * Credentials for this call, keyed by provider id. The routed provider's entry replaces that
   * provider's `ProviderConfig.auth`; other entries are ignored, so a request re-routed to
   * another provider never carries this one's credential. Calls with the same `accessToken`
   * function share one cached token; a credential object made fresh for each call is fine. An empty `apiKey` counts as no credential: the provider's own applies.
   */
  auth?: Record<string, ProviderCredential>;
  /** Observability-only context; adapters must never map it into provider requests. */
  correlation?: {
    /** Preallocated by callers that need to join request content to lifecycle evidence. */
    gatewayCallId?: string;
    threadId?: string;
    turnId?: string;
    iteration?: number;
    agentSlug?: string;
  };
}

/**
 * Canonical error codes surfaced in StreamEvent.error and GatewayError.
 *
 * `provider_error` is the catch-all for unknown/unclassified provider failures,
 * including timeouts (deadline.ts surfaces timeout as a retryable provider_error).
 * `invalid_request` covers missing models, bad config, and upstream aborts.
 */
export type ErrorCode =
  | "network_error"
  | "rate_limited"
  | "server_error"
  | "auth_error"
  | "invalid_request"
  | "content_filtered"
  | "context_overflow"
  | "provider_error";

/**
 * Stream event — the canonical event set that every adapter emits and the
 * caller consumes. Each event is a complete value of the gateway's own types; the
 * generator produces them one-at-a-time so subscribers receive them as they
 * arrive from the provider without waiting for the full response.
 *
 * Ordering contract:
 * - "start" is always first (emitted once per provider call).
 * - Content deltas (text/reasoning/tool_call) are emitted in provider
 *   arrival order. `partIndex` is the provider content-block position: the
 *   Anthropic block `index`, OpenAI Responses `output_index`, or
 *   OpenAI-Chat-Compatible `tool_calls[].index`. It is set ONLY when the
 *   provider exposes a stable source-order position; the openai-compatible
 *   text deltas omit it because Chat Completions do not partition text into
 *   separate content blocks.
 * - "usage" may appear zero, one, or multiple times depending on provider
 *   convention (e.g., Anthropic sends early usage at message_start + final at
 *   message_delta; OpenAI Responses only at response.completed).
 * - "attempt.discarded" may appear between attempts, before the retry's "start". Its output is
 *   not part of the reply.
 * - "end" is always last on success; "error" terminates the stream on failure.
 */
export type StreamEvent =
  | { type: "start"; model: string; provider: string }
  | { type: "text.delta"; text: string; partIndex?: number }
  | { type: "reasoning.delta"; text: string; partIndex?: number }
  | {
      type: "tool_call.delta";
      id: string;
      name: string;
      argumentsDelta: string;
      partIndex?: number;
    }
  | { type: "usage"; usage: Usage }
  /**
   * An attempt the gateway gave up to try again, sent when it had streamed output or reported
   * usage: the provider may charge for it, on top of the call's `end` or `error` result. Its
   * `result` is metered the same way (`meteringStatus`, `outputUsageIncomplete`). A call can have
   * several, and one stopped before the retry starts has no `end` or `error` after it.
   */
  | { type: "attempt.discarded"; result: GenerateResult }
  | { type: "end"; result: GenerateResult }
  | {
      type: "error";
      code: ErrorCode;
      /** Metered partial output when the provider terminates with an error. */
      result?: GenerateResult;
      message: string;
      retryable: boolean;
      retryAfterMs?: number;
      /** Present when the provider answered; absent for network, timeout, and local failures. */
      providerError?: ProviderErrorResponse;
      /** True when the provider refused the request itself, before any stream opened: nothing was generated. */
      refusedAtOpen?: boolean;
    };

/**
 * A parsed tool call extracted from a provider response. `id` is the provider-
 * specific call identifier (Anthropic `tool_use.id`, OpenAI Responses `call_id`,
 * OpenAI-Chat `tool_calls[].id` or a synthesized `call_${index}` fallback).
 * This ID is the stable key used by `tool_result` messages to correlate
 * outputs back to the call.
 */
export interface ToolCall {
  id: string;
  name: string;
  /**
   * Parsed tool-call arguments. When `argumentsParseError` is present, this is
   * `{}` because the provider emitted tool-call JSON that could not be parsed
   * or repaired.
   */
  arguments: Record<string, unknown>;
  argumentsParseError?: { raw: string; message: string };
}

/**
 * Why the provider stopped generating.
 *
 * Provider mapping:
 * - Anthropic StopReason → FinishReason: `end_turn`→`end_turn`, `tool_use`→`tool_use`,
 *   `max_tokens`→`max_tokens`, `stop_sequence`→`stop_sequence`, `refusal`→`error`.
 *   `model_context_window_exceeded` maps to the canonical `context_overflow` error.
 * - OpenAI Responses status: `completed`→`end_turn`, `failed`/`cancelled`→`error`,
 *   `incomplete` maps to `max_tokens` or `error` depending on `incomplete_details.reason`.
 * - OpenAI-Chat finish_reason: `stop`→`end_turn`, `tool_calls`→`tool_use`,
 *   `length`→`max_tokens`, `content_filter`→`error`.
 *
 * Precedence: `tool_use` wins over any terminal status when tool calls were
 * actually assembled (the caller must execute the tools before treating the
 * response as finished).
 */
export type FinishReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "error";

/**
 * The final, complete result of one provider call. Built by the adapter's
 * stream accumulator after all stream events have been processed.
 *
 * `content` is ordered in provider source order (Anthropic block index,
 * OpenAI Responses output_index), not grouped by part type. This preserves the
 * model's intended content sequence: reasoning → text → tool_use interleaving.
 *
 * `toolCalls` is a flat list of every parsed ToolCall in the response, for the caller to run.
 */
export interface GenerateResult {
  content: ContentPart[];
  toolCalls: ToolCall[];
  /** Null when the call was stopped: the adapter's finish reason then says nothing true. */
  finishReason: FinishReason | null;
  usage: Usage;
  /**
   * What a host with `reportsCostUsd` says it charged for this call, to the account whose key made it.
   * Where OpenRouter used a lab key saved in that account, it includes what the lab charged.
   * Left out when the stream ended before the host said, so missing is unknown and 0 is free.
   */
  costUsd?: number;
  model: string;
  provider: string;
  /**
   * The id the provider gave this response, once it has said it (Anthropic's message id, OpenAI's
   * response or completion id, OpenRouter's generation id). Kept on a stopped or failed call too, so
   * a host that can be asked later what a call cost can be asked about this one.
   */
  providerResponseId?: string;
  /** Set on a cancelled or failed stream that reported no usage: the call is unmetered, not free. */
  meteringStatus?: "missing_usage";
  /**
   * Set when the provider reported input usage (e.g. Anthropic `message_start`) but the stream
   * ended before final output usage (`message_delta`) after output was generated. Callers can keep
   * the provider's input/cache counts and estimate output tokens from `content`.
   */
  outputUsageIncomplete?: true;
  /** Populated by the per-attempt gateway loop on every event with a result. */
  timing?: ModelCallTiming;
}

/** Provider-arrival timing for one model request attempt. */
export interface ModelCallTiming {
  /** Wall-clock start of this attempt, retained even under consumer backpressure. */
  requestStartedAt: string;
  /** Adapter invocation to stream-end arrival; null if the pump was already backpressured. */
  latencyMs: number | null;
  /** Adapter invocation to first output; null if absent or the pump was already backpressured. */
  timeToFirstTokenMs: number | null;
  /** First output to stream-end arrival; null if absent or any consumer backpressure occurred. */
  generationMs: number | null;
}

/**
 * A short-lived access token and when it stops being valid (Unix seconds; `null` when unknown,
 * which the gateway treats as valid until a call fails with 401).
 */
export interface AccessToken {
  token: string;
  expiresAt: number | null;
}

/**
 * Mints an access token. Structurally the Anthropic SDK's `AccessTokenProvider`, so
 * `oidcFederationProvider(...)` plugs in unchanged. `forceRefresh` asks for a new token even if
 * the provider holds an unexpired one. The gateway caches the result and calls this once at a
 * time per token function.
 */
export type AccessTokenProvider = (opts?: { forceRefresh?: boolean }) => Promise<AccessToken>;

/**
 * What a call to one provider authenticates with: a static key, or a token provider for
 * workload identity federation. Never serialized, traced or put in an error message by the
 * gateway; the host must keep it out of anything it captures.
 */
export type ProviderCredential = { apiKey: string } | { accessToken: AccessTokenProvider };

/** The provider adapters createAdapter (create-gateway.ts) can build. */
export type BuiltinAdapter = "anthropic" | "openai" | "openai-compatible" | "gemini";

/**
 * A configured provider entry. `adapter` selects the provider adapter factory
 * in createAdapter (create-gateway.ts). `baseUrl` overrides the provider's
 * default API endpoint.
 */
export interface ProviderConfig {
  id: string;
  adapter: BuiltinAdapter;
  /** The provider's own credential, used by every call that carries none for this provider. */
  auth?: ProviderCredential;
  /** Extra headers sent on every request to this provider. Not a credential: nothing secret belongs here, since the host may log config. */
  headers?: Record<string, string>;
  baseUrl?: string;
  /**
   * The host fetches image links. Whether an OpenAI-compatible host does is its own fact, so
   * the wire defaults to bytes only (as the Vercel AI SDK does); the other wires decide for
   * themselves and ignore this.
   */
  imageLinks?: true;
  /**
   * The host accepts `stream_options.continuous_usage_stats` on Chat Completions so every streamed
   * chunk carries cumulative token usage (e.g. DeepInfra / vLLM). Off by default because strict
   * OpenAI-compatible endpoints reject unknown `stream_options` fields.
   */
  continuousUsageStats?: true;
  /**
   * Top-level request body field name that an OpenAI-compatible host maps
   * `GenerateRequest.promptCacheKey` to (e.g. `"session_id"` on OpenRouter or
   * `"prompt_cache_key"` on OpenAI Chat Completions). Unset, the key is not sent, since strict
   * endpoints reject unknown fields. Only the `openai-compatible` adapter reads this. It cannot
   * replace a field the gateway sets.
   */
  promptCacheKeyField?: string;
  /**
   * The host speaks OpenRouter's `reasoning` and `reasoning_details`: it streams a model's thinking in
   * both, and takes the details back, signatures and encrypted data included. Set, thinking goes back
   * to the model that wrote it, which some models need between tool calls, except to Claude, which can
   * refuse it after a change to the prompt. Unset, visible thinking is
   * read from `reasoning_content` and none is sent back, since strict endpoints reject unknown
   * fields. Only the `openai-compatible` adapter reads this.
   */
  reasoningDetails?: true;
  /**
   * The host ends a reply with what it charged, in USD, as `usage.cost`, as OpenRouter does. Off by
   * default because another host's `cost` could be in any unit. Only the `openai-compatible` adapter
   * reads this.
   */
  reportsCostUsd?: true;
  /** Gemini endpoint accepts the signature-validator sentinel. Defaults to true (Developer API); set false for Vertex. */
  skipThoughtSignatureValidator?: boolean;
  /**
   * Per-provider inactivity stall timeout override (ms), used when `GatewayConfig.attemptStallMs`
   * is unset — e.g. for hosts like Gemini Developer API that buffer complete tool calls without
   * streaming intermediate chunks. 0 disables the stall guard for this provider.
   */
  attemptStallMs?: number;
  models: ProviderModel[];
}

/**
 * Gateway configuration — the single input to createGateway().
 *
 * Policy knobs:
 * - `attemptStallMs`: inactivity (stall) timeout for one provider attempt
 *   (default `DEFAULT_ATTEMPT_STALL_MS`). Enforced by the deadline helper, which aborts the in-flight
 *   provider stream when no progress arrives within the window. Every stream
 *   event re-arms it, so a slow-but-streaming model is never killed. 0 disables.
 * - `attemptCeilingMs`: absolute backstop for one provider attempt (default
 *   `DEFAULT_ATTEMPT_CEILING_MS`), fixed from attempt start. Not the normal terminator; 0 disables it
 *   for self-hosted models. Timeouts are retryable.
 * - `retry`: controls per-provider retry with exponential backoff. Only
 *   retries before committed output (visible text or a tool call) has been
 *   emitted to the caller; reasoning-only attempts are retryable.
 */
export interface GatewayConfig {
  providers: ProviderConfig[];
  defaultModel?: string;
  /** The reasoning ladder, lowest first: the order `GenerateRequest.reasoning` levels compare in when a model lacks the one asked for. */
  reasoningLevels: readonly string[];
  /** Inactivity window for one provider attempt; re-armed on every event. 0 disables. */
  attemptStallMs?: number;
  /** Absolute ceiling for one provider attempt. 0 disables. Retry/backoff is outside this window. */
  attemptCeilingMs?: number;
  retry?: { maxAttempts: number; initialDelayMs: number; maxDelayMs: number };
  /** Warnings while the gateway is built (e.g. duplicate model IDs skipped). */
  onWarning?: (span: TraceSpan) => void;
}

/** Minimal trace span passed to `GatewayConfig.onWarning`. */
export interface TraceSpan {
  name: string;
  attributes?: Record<string, unknown>;
}
