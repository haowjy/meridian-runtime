# Gateway

The gateway normalizes Anthropic, OpenAI, Gemini, and OpenAI-compatible providers behind
one streaming `Gateway` port. It owns routing, retry/deadline policy, usage
normalization, cancellation settlement, and provider-error mapping.

## Package boundary

The gateway reads no environment variable itself: keys arrive in `ProviderConfig`, and every SDK client option
that would default from the environment is passed explicitly. The one exception is the SDKs'
own `ANTHROPIC_CUSTOM_HEADERS` and `OPENAI_CUSTOM_HEADERS`, which no client option turns off. Entries (under `@meridian-flow/runtime`): `./gateway` (the port, adapters,
domain types), `./gateway/shapes` (usage, provider error, JSON value: no Node built-ins and no SDKs, so
a host can re-export them into a browser bundle), `./gateway/mock-script` (the mock's zod
script schemas, the one definition a host can re-export) and `./gateway/mock` (the mock server,
which needs `node:http`).

What a host offers, charges and reads from its environment stays in the host: its model list with
prices, its key variables, its observability, its dev overrides. Meridian Flow's is described in
[its gateway wiring CONTEXT](https://github.com/haowjy/meridian-flow/blob/main/apps/server/server/lib/gateway/.context/CONTEXT.md).

## Credentials

A credential is `{ apiKey }` or `{ accessToken: AccessTokenProvider }` (`domain/types.ts`; the provider
returns `{ token, expiresAt }`, Unix seconds or `null`, and is structurally the Anthropic SDK's, so
`oidcFederationProvider(...)` plugs in). Precedence: `GenerateRequest.auth[providerId]`, else
`ProviderConfig.auth`, else none (a placeholder key, for mock and self-hosted endpoints). The request's
map is keyed by provider id so a wrapper that re-routes a request (a host's model override) cannot send one
provider's credential to another; entries for other providers are ignored. `ProviderConfig.headers`
are plain extra headers, not a credential.

- Each adapter keeps one SDK client per `accessToken` function (`adapters/credentials.ts`, a
  `WeakMap`), so a host may build the credential object inline on every call and still share the
  token cache. A key's client is derived per call (a few microseconds, nothing to cache), so a host
  with a key per tenant holds no memory per key.
- An empty `apiKey` is no credential, on the request and in `ProviderConfig.auth` alike: the
  request falls back to the provider's own credential, then to the placeholder key.
- The Anthropic SDK (1.x) sends a key as `Authorization: Bearer`, not `x-api-key`; the API accepts both.
- Every wire authenticates a token the same way. The SDK gets a placeholder key and a `fetch`
  (`bearerFetch`) that replaces `Authorization` with the token and drops `x-api-key` and
  `x-goog-api-key`. `tokenSource` caches the token until 60 s before `expiresAt`, shares one
  in-flight mint per token function, and a mint that rejects keeps its `forceRefresh` for the next
  attempt. Anthropic also gets `anthropic-beta: oauth-2025-04-20` merged into any beta header. The
  Anthropic SDK's own `credentials` is not used: its one 401 refresh needs `maxRetries` above 0,
  which would also retry 5xx and 429 inside a call. Doing it in `fetch` rather than an async
  `apiKey` is what gives Gemini a Bearer at all: the SDK always sends `x-goog-api-key` for a key and
  uses Google ADC without one, but takes a custom `fetch`. A developer-API OAuth token may also
  need `x-goog-user-project`: set it in `ProviderConfig.headers`.
- A 401 on a request that used a token is retried once, inside `fetch`, with a freshly minted token
  (`forceRefresh`). No response byte has reached the caller at that point, and a request body that
  is a stream is not retried. A second 401 is `auth_error`. A 401 on a key is `auth_error` at once.
  Concurrent rejections of one token mint once.
- A token provider that throws ends the call with an error event, classified like an HTTP failure by
  the thrown error's `status` (403 is `auth_error`, 5xx retryable). Without a status it is a
  retryable `provider_error`. An SDK that wraps the failure (OpenAI's "Connection error.") is read
  through `error.cause`. The text is the host provider's own: the gateway adds nothing to it, so
  the provider must keep secrets out of its error messages.
- The gateway never serializes a request, a config or a credential into events, spans or error
  messages; error text comes from the provider's response or the token provider's own message. A
  host that captures requests must leave `auth` out: copy the fields it wants, not the request minus a denylist.

## Port and attempt policy

`Gateway.stream()` yields canonical `StreamEvent`s and `listModels()` completes the port.
A stop ends the stream with exactly one
`end`, built in the shared envelope (`adapters/provider-stream.ts`) from what the adapter had
accumulated: the envelope races the SDK against the abort, so a rejecting, returning or hung SDK
all end at once, with the text and usage so far. `attempt-stream.ts` stamps that `end` (and any
real `end` after the stop) with `finishReason: null`, since the adapter's reason says nothing true,
and stamps any terminal `result` (on `end` or `error`) with `missing_usage` when no provider usage
arrived. On Anthropic, a stream aborted after `message_start` and streamed output (before
`message_delta`) sets `outputUsageIncomplete: true` so callers can keep the provider's input/cache
usage and estimate output tokens from `content`. A timeout aborts the same signal and stays an
error: `attempt-stream.ts` keeps reading until the envelope's `end` (events already buffered
still reach the caller) and turns it into the timeout error, carrying the adapter's partial
`result` (with `finishReason: "error"`) when content or provider usage accumulated, so callers keep
the visible text and settle billing. It relies on every adapter running in the envelope. A transport error the envelope catches attaches
the same partial `result`; when `open()` itself throws an HTTP error before any frame arrives, the error event sets `refusedAtOpen: true`.
Every stream accumulator starts with `finishReason: null`: if a stream closes normally without an abort or a terminal stop reason,
the envelope yields a retryable `network_error` (carrying the partial `result` with `finishReason: "error"` when content or usage accumulated) instead of `end`.
A stop before an attempt starts, including one during retry backoff, made no call for that attempt
and ends the stream with no `end` or `error`.
`ProviderConfig.continuousUsageStats` opts an OpenAI-compatible host (such as DeepInfra / vLLM)
into `stream_options.continuous_usage_stats: true` so every streamed chunk carries cumulative usage.
`ProviderConfig.promptCacheKeyField` names the top-level JSON field an OpenAI-compatible host maps
`GenerateRequest.promptCacheKey` to (for example `session_id` or `prompt_cache_key`); unset, the key
is not sent, so strict endpoints receive no unknown field. `ModelInfo.extraBody` adds static top-level
JSON fields to a model's Chat Completions requests. Neither can replace a field the gateway sets; an
`extraBody` `max_tokens` or cache-key field applies only when the request gives no value for it.
Where the routed model is known, `attempt-stream.ts` calls `resolveCall()`
(`domain/resolve-call.ts`, given `GatewayConfig.reasoningLevels`) once and hands the adapter a `ResolvedCall`:
`{ cacheTtlSeconds, longCacheWrites, reasoning: "default" | { effort } }`. Adapters
only map it to wire fields and reject at construction (`assertCacheTtlsOnWire`) a model
whose cache lifetimes they cannot send. The host's model list (`ProviderConfig.models`) maps
model IDs to provider adapters and carries, per model, context, pricing, cache descriptor and the
required tokenizer family. Duplicate model IDs warn during construction rather than silently replacing
an entry. `ProviderModel.providerModelId` is the name a provider's API knows a model by when it differs from `id` (one model served by several hosts under different names): every adapter sends `providerModelId ?? id`, and routing, events, results and errors keep `id`. Where a host keeps those facts and how it checks them is the host's own.

`attempt-stream.ts` is the only retry layer. Provider SDK retries are disabled.
Retry occurs only before committed text or tool output; reasoning-only
output is retryable. Backoff honors provider retry hints and is abort-aware.
A failed attempt that is retried and has a `result` is reported as `attempt.discarded` before the
backoff. It is its own event, not a list on the terminal result, because a stop during backoff has
no terminal result, and so that `end` and `error` keep describing only the reply: a host that charges for
the reply can ignore the event, and one that tracks what providers cost adds each one. Where
`ProviderConfig.reportsCostUsd` is set, `costUsd` on a result is the host's own number: use it when it is
there and estimate when it isn't. A result can have no usage and still have a cost.
`providerResponseId` is set as soon as the provider names the response, so a stopped call has it
too when it got that far: a host whose provider can be asked later what one call cost (OpenRouter's
`GET /generation?id=`) asks about a call that ended without its cost. The `openai-compatible`
adapter takes it from OpenRouter's `x-generation-id` header, which arrives before any chunk, else
from the first chunk's `id`.
The gateway never falls back to another provider. A host that does so makes a second `stream()`
call, and every `result` names the provider and model that produced it.
Each attempt has an inactivity stall timer and an absolute ceiling timer on one
derived signal. Every stream event re-arms the stall timer, so a slow model that
keeps streaming is never killed; the ceiling is a backstop, not the normal end.
Adapters also call an `onProgress` hook from `attempt-stream.ts` for signs of life that emit no
event. The `anthropic`, `openai` and `openai-compatible` adapters call it on every chunk of the
response body (`withBodyProgress`), because their SDKs drop keepalives such as `event: ping` and
OpenRouter's `: OPENROUTER PROCESSING`; Gemini calls it on every SDK frame. A connection that only
ever sends keepalives therefore ends at the ceiling, not the stall timer.
`attemptStallMs` and `attemptCeilingMs` in the gateway config override the defaults in
`deadline.ts` (`DEFAULT_ATTEMPT_STALL_MS`, `DEFAULT_ATTEMPT_CEILING_MS`); 0
disables either. A `ProviderConfig` may also set `attemptStallMs` for a host that buffers
complete tool calls without streaming (such as Gemini Developer API); `GatewayConfig.attemptStallMs`
wins when set, else `ProviderConfig.attemptStallMs`, else `DEFAULT_ATTEMPT_STALL_MS`.
A timeout is a retryable provider error. Iterator cleanup
cannot hold cancellation hostage.

## Canonicalization and errors

Adapters normalize provider usage into the shared `Usage` contract and validate
it before returning. Provider counters differ, so adapters, not a host's billing
code, own cache-counter conversion. Cancelled-call settlement is generic and
owned by the gateway.

A close is `ok`, `error`, or `cancelled`. `cancelled` requires causal abort
evidence: the thrown error is the signal reason or an `AbortError`; message text
such as "Aborted" is insufficient. Error codes populate both provider-facing
close metadata and correlation fields.

One HTTP error policy handles all adapters: network/408/429/5xx retry; 401/403
map to `auth_error`; 400 matches shared `invalid_request`, `context_overflow`,
or `content_filtered` patterns; other 4xx are non-retryable provider errors.
`x-should-retry: false` wins. Context-window refusals normalize to
`context_overflow` with metered partial usage so the caller can trim the history and retry once.

Provider terminal failure/truncation takes precedence over accumulated tool calls:
OpenAI incomplete/failed responses and compatible length/content-filter finishes
never become successful tool-use just because a call was streamed earlier.

The dev mock answers with a queued script step or its default response, never by what the prompt
says: a phrase it reacted to would be one host's, and another host's prompt could set it off. The
default response is tool-free; `times` belongs only to the script queue.

The compatible accumulator persists visible thinking (`reasoning_content`) as a canonical
reasoning part before text and tools. With `ProviderConfig.reasoningDetails` it reads OpenRouter's
`reasoning` instead, and keeps its `reasoning_details` with the provider and model they came from. Those
go back, not the text, which would lose signatures. Claude's thinking on OpenRouter is only shown: Claude can
refuse it once anything before it changed, and Chat Completions can't send the `drop_block` that the Anthropic
adapter sends. Like text, thinking is included in the adapter's partial result on cancellation;
whether to keep it is the caller's choice. This does not change
the gateway's reasoning-only retry rule. The Chat Completions protocol does not
supply arbitrary block positions.

The mock reports request-derived synthetic input usage so a host can test its history
trimming against long histories. These counters test control flow, not provider
pricing or cache performance.

`parseToolCallArguments` parses the final raw JSON, repairs it when possible, and returns a
typed parse failure if it cannot make an object. A caller previewing streamed tool input can feed
each raw delta once into one `StreamingJsonParser` per call. Its `append` returns a live object:
nested values and open strings update in place, scalars arrive at their delimiter, and a malformed
prefix stops the preview. It does not repair JSON or certify final arguments. Use the final parser
for that and validate its result against the original tool schema before execution.

## Media

One part, `MediaPart` (`{ type: "media", mediaType, filename?, source }`), carries an image or a
PDF in a user message and inside a `ToolResultPart`, whose `content` is an array of text and media
parts. `source` is `{ url }` (https only; a data URL is refused), `{ data }` (base64) or
`{ reference: { provider, id } }` (a provider's own file id, for the provider that issued it; no
mapper sends one yet and one reaching a mapper is an error). `mediaType` is required and never
guessed from a URL. A mapper never downloads a link: a source its wire can't take is an error,
and the caller decides between link and bytes before building the request: only the caller knows
where a file lives and how often the same file is sent.

Two levels, in `domain/media.ts`. The model says what it takes: `ModelInfo.inputModalities`
(models.dev's `modalities.input`) and `maxLinkBytes`, the largest file its provider fetches by
link where documented. The wire (`ModelInfo.wire`, stamped from the provider's adapter when the
gateway is built) says whether a link works per kind and where a tool result's media goes.
`placeMedia(model, { mediaType, sizeBytes? })` answers `link`, `bytes` or `none` plus the
placement; it takes the model, not the wire, so the Gemini wire can key placement on the
model's `functionCallIds` (nested `functionResponse` parts need Gemini 3, and `placeMedia` answers
`none` for a file in a tool result, with `inToolResult`, for a Gemini model without it). The gateway
never reads a model id: the host sets `functionCallIds`. A PDF is held only to the token-fit check
(`PDF_PAGE_TOKENS` per page against `PDF_CONTEXT_SHARE` of the window); no per-provider page cap.
It also answers `none` for an image type the wire doesn't accept (each wire lists its types), so
the caller can send the preview instead.

`ModelInfo.mediaLimits` holds what a provider documents beyond that, each field set only where it
is documented: per image `maxImageBytes` (the image file; a provider's base64 limit divided by
4/3) and `maxSide` (longer side in px); per request `maxImages`, `maxTotalImageBytes` (image files
summed, sent inline or by link) and `maxRequestBytes` (the body, of which inline media count at
`inlineMediaBytes`, a link nothing); and `manyImages` (above `above` images in one request, every
image must be at most `maxSide` px on its longer side: Anthropic's 20 and 3,000).

`placeMedia` judges one file and applies the per-file rules. `fitMedia` is what a caller uses
for a request: it takes each candidate file and any preview, and returns the original, the
preview or nothing for each file, plus whether the set fits the request-level limits. It
sends the preview where the original is refused and where the original
would go inline, since a smaller file is cheaper at base64 size. The request's non-media bytes
(`textBytes`, a function called only when some file goes inline) come off `maxRequestBytes`; where the provider documents no request size, the
caller's own `inlineBytes` bounds inline media, so no route is unbounded. `share` leaves room
under the limits. Which files to drop when a set doesn't fit (prompt-cache policy) is the
caller's; it calls `fitMedia` again on what is left. A file that breaks a request limit on its own
is refused (the caller never evicts for it), and `fits` is false while the many-image rule
refuses an image that a smaller set would take, so the caller's drop lifts the rule.

| Wire | Link | Tool result media |
|---|---|---|
| `anthropic` (Messages) | image, PDF | inside `tool_result.content` as `image`/`document` blocks; an `is_error` result carries text only (Anthropic rejects media in it) and its media follow the tool results in the same user message |
| `openai` (Responses) | image, PDF | inside `function_call_output.output` as `input_image`/`input_file` |
| `openai-compatible` (Chat Completions) | image only, and only where the provider's `imageLinks` is set (default: bytes) | one user message after the run of `tool` messages, each attachment group named by its tool call; a PDF is bytes only (`file` with `file_data`) |
| `gemini` (native `generateContent`) | image, PDF (`fileData`, up to 15 MB) | `functionCallIds` models: inside `functionResponse.parts` (`fileData` or `inlineData`); others: none |

Image types by wire: Anthropic JPEG, PNG, GIF, WebP; OpenAI and Chat Completions PNG, JPEG, WebP, GIF;
Gemini PNG, JPEG, WebP, HEIC, HEIF (Google lists only PNG, JPEG and WebP for a function response
and nothing rejects the others before the request).
Whether a Chat Completions host fetches image links is that host's fact, so it is
`ProviderConfig.imageLinks` (stamped on `ModelInfo.imageLinks`), not assumed of the wire.

A PDF sent as bytes always has a filename (`document.pdf` by default); one sent by link needs none.
Provider facts and the reasons behind this are in
[files the model sees](https://github.com/haowjy/meridian-flow-docs/blob/main/kb/wiki/agents/files-the-model-sees.md).

## Gemini adapter

`adapters/gemini/` calls the native `generateContent` API through `@google/genai`; the SDK reads
every environment option (the key, Vertex mode, project, location, base URL, API version)
only when it is unset, so the adapter passes each, and it retries nothing unless `retryOptions`
is set, which it never is. If the machine sets both of the SDK's own Google key variables it
prints a console warning (once per client), and the explicit key still wins.

- A tool result is a `functionResponse` named for its call, found from the earlier `tool_use`;
  results of parallel calls share one user turn (adjacent same-role messages merge).
- Thought signatures live in `providerOptions.gemini.signature` beside `meridian: {provider,
  model}` on the text, reasoning or `tool_use` part they came on, and go back only to that
  provider/model. A replayed first function call of a `functionCallIds` model without one gets
  `skip_thought_signature_validator` where the endpoint accepts it. `ProviderConfig.skipThoughtSignatureValidator`
  defaults to true for the Gemini Developer API; set it to false for Vertex so the mapper omits the
  sentinel without affecting replay of real signatures. This setting only changes the request
  body; it does not select Vertex routing or authentication.
- `Usage` folds thought tokens into `outputTokens` and tool-use prompt tokens into `inputTokens`.
  A file fetched by link is counted in `totalTokenCount` only (`promptTokenCount` is absent), so
  the input is read from the total.
- Google answers a bad key with 400 `API_KEY_INVALID`; the adapter maps it to `auth_error`. The
  SDK's `ApiError` keeps the body as JSON text (twice wrapped for a non-JSON-typed body) and drops
  the headers, so `geminiErrorShape` rebuilds the status, message and `RetryInfo` delay for the
  shared error mapping.
- Caching is automatic, with one lifetime (5 minutes, Gemini 4) and no field to choose it. A model that
  declares it is one whose cache writes are billed: a `none` call to it sends `cacheControl: { mode: "OFF" }`,
  which stops writes and still reads the cache. A model that declares null gets no field, because Gemini 3 and
  older write for free and Vertex doesn't take it.
- Gemini reports no count of written tokens. For a model with a lifetime, all input that wasn't read from
  the cache counts as `cacheWriteTokens`, except the last 2,050 tokens, once the prompt reaches 4,096
  tokens, the least Gemini caches. Google [says](https://ai.google.dev/gemini-api/docs/caching#multi-turn-delta-rule)
  it computes that tail of every request again at the standard input rate, so on a short turn it was mostly
  written before. This is an estimate: a first call may write its tail too, and it also counts writes when the Google project turns cache writes off by default, which the reply doesn't show.
  Read the real count instead as soon as `usageMetadata` has one.
- `automaticFunctionCalling` and `automaticContinuation` are off, so the
  SDK never loops or re-sends a request behind the gateway's retry layer.
- `rewriteConstAsEnum` rewrites string/number `const` to single-value `enum` in
  `parametersJsonSchema` (Gemini ignores `const` there), respecting JSON Schema name-maps and
  literal-value keywords so a property literally named `"const"` is untouched.
- Sampling-accident finish reasons (`MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`,
  `MALFORMED_RESPONSE`) yield a retryable `provider_error` with final usage; `promptFeedback.blockReason`
  yields a non-retryable `content_filtered` error with the block reason, message, and blocked safety ratings.

## Cache, reasoning and tool schemas

A model entry carries its offering's `promptCache: { kind, shortTtlSeconds, longTtlSeconds }`; `null`
means the provider documents no lifetime, which is unknown, not infinite (a host's cache prediction
should read it as cold). Set `ModelInfo.effortInvalidatesCache` to true or omit it when the wire
sends effort in the cached prefix, as Anthropic does today with top-level `output_config.effort`.
Set it to false only when the model's endpoint applies effort outside the cached prefix. Model
support for per-message effort alone does not make an effort swap preserve the cache.
Each adapter keeps one table of the
lifetimes its wire can express, used for both the creation-time check (`assertModelsOnWire`) and the
request mapping (OpenAI: 30m and 12h; Anthropic: 5m and 1h, explicit models only; Gemini: 5m
for both, or null for both where it documents no lifetime).

`GenerateRequest.promptCacheRetention` is required: `long`, `short`, or `none`, which resolves to a null
lifetime so no mark is sent (OpenAI still keeps its 30m default; the gateway can't turn it off. Gemini
writes by default too, and there `none` turns it off).
`longCacheWrites` is true when the request is long and the two lifetimes differ; when a provider omits the
cache-write split by lifetime, adapters attribute all writes to the lifetime the request asked for.

Only `explicit` offerings get `cache_control`. Within Anthropic's 4-breakpoint limit, the Anthropic
adapter marks the last tool definition (when tools are present), the first system text block
(leaving any subsequent dynamic system blocks unmarked so a static agent prompt caches across
chats), and the last block of the two most recent wire `user` messages (tool results are user turns
there). Wire user messages never carry thinking blocks. DeepSeek gets no marks and keeps a joined
`system` string (`"\n\n"` between blocks). The request carries no marks of its own, so every
Anthropic-format request is marked the same way. `resolvePromptCacheMarks(request, model, call)`
(`./gateway`) reports those marks as indices into the canonical request by running the adapter's
own mapping, which records the canonical part behind each wire message's last block. It needs the
call because which messages reach the wire, and so which user turns merge, depends on it: a call
that drops an assistant turn's only reasoning joins the user turns on either side.

`Usage.cacheWriteLongTokens` (Anthropic's `cache_creation.ephemeral_1h_input_tokens`; OpenAI's
`cache_write_tokens_details.ttl_12h_tokens`) is the long part of `cacheWriteTokens`, for a host that
bills the two rates apart.

Reasoning is data. A model row's `reasoning.efforts` lists its levels (models.dev's
`reasoning_options`, lowest first; `none` means it can switch off), and the host passes the ladder those
names sit on as `GatewayConfig.reasoningLevels`. The package keeps no level list. `resolveReasoning(requested,
support, levels)` (pure, exported from the browser-safe `./gateway` so a UI can show the level a call runs
at) returns `default` for an absent request; the requested level when the model lists it; else the listed
level nearest on the ladder (a tie goes up, never onto `none` unless `none` was asked, so asking `none` of
a model that can't switch off gives its lowest other level); else `default` when nothing can be picked.
A reasoning model whose row lists no level therefore gets `default` for any request, `none` included: such
models take no effort parameter on the wire, so sending one would be rejected. This is the one place the
gateway differs from Mars's `resolveEffort`, which would return the requested level for such a row.
Adapters translate only where their wire spells a level differently. OpenAI Responses sends
`store: false`, `include: ["reasoning.encrypted_content"]`, and `reasoning.effort` with
`summary: "auto"` (`none` without the summary); it streams `response.reasoning_summary_text.delta`
(falling back to `item.summary`), replays encrypted reasoning and message `phase` only on an exact
provider/model match, and preserves interleaved assistant part order. `openai-compatible` sends every level as
`reasoning_effort`, `none` included, and replays thinking only to a host with
`ProviderConfig.reasoningDetails`, on an exact provider/model match. Gemini sends `thinkingLevel`
upper-cased and `none` as `thinkingBudget: 0`.

Anthropic uses beta Messages and appends `thinking-binding-controls-2026-08-01` to the outgoing
`anthropic-beta` header, retaining configured betas and OAuth. An explicit level maps to
`output_config.effort`. Thinking-capable models send adaptive thinking (or enabled thinking with
the model's `reasoning.anthropicThinkingBudgetTokens`) even at default effort. Both modes request
`block_binding.prefix_mismatch_behavior: "drop_block"`. With binding controls, signed and redacted
thinking can go back to the issuing provider even when the target model differs. When the mapper
sends no `thinking` config, it replays only blocks from the same provider and model. Signed and
redacted thinking blocks keep their original order even when assistant messages merge; with
`drop_block`, the provider drops unreadable or prefix-mismatched blocks without billing for them
and lists them in `input_transformations` on the response. If effort resolves to `none`, the mapper
sends disabled thinking with no binding controls and leaves out all historical thinking. A model that
declares `reasoning.thinksByDefault` (for example, DeepSeek) still gets an empty thinking block
before a replayed tool call when the turn has no thinking and the call is not switched off.

Valid Anthropic tool IDs pass through unchanged. IDs outside the wire's 1–64 ASCII letters, digits,
underscores and hyphens are mapped by the same deterministic function on calls and results, without
altering the stored ID.

A provider row declares `projectToolSchema` (copied onto `ModelInfo`; only Anthropic) to get
`anthropicToolSchema` on its tools; the adapter reads the flag and `model.provider`, never a provider id
literal. Direct Anthropic rejects a root `oneOf` or `anyOf`, so the adapter advertises one object
envelope carrying each command's purpose, required and allowed fields, and command-tagged descriptions
generated from the Zod branches; execution validates the unchanged canonical schema. Every tool on the
Anthropic adapter sets `eager_input_streaming: true` so large tool arguments stream `input_json_delta`
incrementally instead of buffering server-side until complete. Other providers
receive the canonical unions unchanged, and a root `allOf` is refused at tool registration.

`GenerateRequest.maxOutputTokens` overrides the per-call output limit on every adapter
(`max_tokens`, `max_output_tokens`, or `maxOutputTokens`). When omitted, adapters that require an
explicit provider field (Anthropic) send the model's `maxOutputTokens`, and the others leave the
provider default.

## Context sizing

`estimateModelJsonTokens`, `estimateModelPartTokens`, `estimateOutputTokens` and
`estimateRequestTokens` (`domain/token-estimate.ts`) estimate request and streamed-output size
conservatively by tokenizer family and CJK script, with fixed allowances for images and PDFs. They can
anchor to the last provider-reported `inputTokens`, so only newly appended messages are estimated.
When to warn, compact or split is the host's policy, not the gateway's.
