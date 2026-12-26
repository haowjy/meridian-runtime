# Web contracts

Hosts choose the providers, keys and their order. Each search chain and reader owns its
cooldown state. A typed provider error can open a cooldown. Provider API requests
never follow redirects and treat a redirect as a `transient` failure. An empty search result
list (`[]`) is a valid answer: it leaves the provider healthy and stops the fallback chain.
Hosted fetch failures for one URL leave the provider healthy. Caller cancellation
or a typed `aborted` error stops the chain. A provider's untyped `AbortError` is
a transient failure when the caller hasn't canceled. An attempt list contains only
calls actually made, in order. The attempt hook sees those same entries. If all
providers are cooling down when a call starts, the chain probes the one due back first.

The direct reader checks URL policy and public IPs before each hop. Any port is allowed except
the Fetch standard's blocked ports (such as 22 and 25), which undici refuses and the reader
reports as `unreachable`. undici's fetch adds `sec-fetch-mode`, which some sites
(web.archive.org) answer with 429 whatever its value, so a dispatcher interceptor drops it; the
other headers undici adds (`accept-language`, `accept-encoding`) stay. The connector validates
DNS answers in the lookup the socket itself uses. It rejects the whole answer if it contains
a private or special-purpose address, or one of this machine's own addresses: a public address
of the machine itself reaches services bound to every interface, past any outside firewall. Custom dispatchers must enforce the same DNS
invariant. Redirects never replay a body or headers outside the request's safe list.

Direct requests check robots rules per origin, including redirected destinations. A bounded
24-hour cache shares each origin's rules and fails open when they cannot be read. Then each
hop enters a per-host FIFO queue. The fetch timeout starts after admission and covers
the response body. The slot is released before HTML work, which runs in a separate worker with
its own deadline: the bot-check markers, then extraction. The markers' regex can take seconds on a
broken page, so it must not run on the main thread; a page out of time is `no_text`. PDF and raster signatures take precedence over the declared
type. Streamed body limits apply before conversion. Text uses a byte-order mark first, then a recognised `Content-Type` charset, then an HTML
charset declaration in the first 1 KiB (mapping meta UTF-16 to UTF-8 and `x-user-defined`
to windows-1252). If no recognised charset is found, the reader uses UTF-8.

A site's 429, or 503 with `Retry-After`, is `rate_limited` with the wait it asked for. The reader
does not wait and retry inside the call: the limits seen in use are daily quotas or per-client
limits, which a short wait does not lift and a hosted provider's own address may. A 503 without
`Retry-After` is `unreachable`.

Hosted providers are called only for a direct bot check, empty extract, HTTP 403 or a rate limit.
Robots refusals, invalid or unreachable addresses, missing pages, unsupported types and
oversize bodies are terminal. A hosted provider may see the page URL when it is called;
without fallbacks, the reader does not send the URL to a hosted service.
