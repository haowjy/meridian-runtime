# Web contracts

Hosts choose the providers, keys and their order. Each search chain and reader owns its
cooldown state. A typed provider error can open a cooldown. Provider API requests
never follow redirects and treat a redirect as a `transient` failure. An empty search result
list (`[]`) is a valid answer: it leaves the provider healthy and stops the fallback chain.
Hosted fetch failures for one URL leave the provider healthy. Caller cancellation
or a typed `aborted` error stops the chain. A provider's untyped `AbortError` is
a transient failure when the caller hasn't canceled. `onAttempt` sees only
calls actually made, in order. If all
providers are cooling down when a call starts, the chain probes the one due back first.

The direct reader checks URL policy and public IPs before each hop. Any port is allowed except
the Fetch standard's blocked ports (such as 22 and 25), which undici refuses and the reader
reports as `unreachable`. undici's fetch adds `sec-fetch-mode`, which some sites
(web.archive.org) answer with 429 whatever its value, so a dispatcher interceptor drops it; the
other headers undici adds (`accept-language`, `accept-encoding`) stay. The connector validates
DNS answers in the lookup the socket itself uses. It rejects the whole answer if it contains
a private or special-purpose address, or one of this machine's own addresses: a public address
of the machine itself reaches services bound to every interface, past any outside firewall.
Custom dispatchers must enforce the same DNS invariant. Redirects never replay a body or headers
outside the request's safe list.

Direct requests check robots rules per origin, including redirected destinations. A bounded
24-hour cache shares each origin's rules and fails open when they cannot be read. Then each
hop enters a per-host FIFO queue. The fetch timeout starts after admission and covers
the response body. The slot is released before HTML work, which runs in a separate worker with
its own deadline; a page out of time is `no_text`. PDF and
raster signatures take precedence over the declared type. Streamed body limits apply before
conversion. Text uses a byte-order mark first, then a recognised `Content-Type` charset, then an
HTML charset declaration in the first 1 KiB (mapping meta UTF-16 to UTF-8 and `x-user-defined` to
windows-1252). If no recognised charset is found, the reader uses UTF-8.

Text that is neither Markdown nor HTML (JSON, CSV, XML, source code, `text/plain`) is a
`plain_text` page: the decoded text untouched, with the media type the site declared. A host that
parses it as Markdown changes it (escapes, indentation, entities), so the type is there for the host
to keep it as the kind of file it is.

Extraction parses HTML as a browser does (parse5), so a page that leaves out `<body>` or `<html>`,
as HTML allows, still has a body; linkedom alone keeps the tags as written. The worker's 128 MB
limits its heap, not all a read costs the host: the page and result strings and the worker itself
come on top, and a hostile page added about 320 MB to the process. To fit long pages under that
limit, extraction keeps one page in memory at a time: Readability gets the page itself, not a copy,
and a page it doesn't read as main is parsed again for the whole read. Markdown is built from
the DOM, never from an HTML string. A 4 MB book
(War and Peace) fits in about a second of CPU on a fast machine; a 7 MB page (Gutenberg's complete
Shakespeare) runs out of memory and is `no_text`. The deadline defaults to 10 s because the memory
limit makes waiting the only cost of a long page, and production runs on a small shared CPU: even on
a fast laptop, four War and Peace reads at once each took longer than 3 s.

Main is Readability's box when the page states when it was published (JSON-LD of an article type,
or `article:published_time`) and the box holds 500 characters; without a date it must also hold a
third of the page. An index's box is often its introduction without the list, which is what the
reader came for. Neither the box's share of the page nor what was dropped tells the two apart: a
short news article is a tenth of its page, under menus and promos that are links like an index's
list. When the date is wrong about an index (a serial's contents page in WordPress), the reply
still says `main` and the caller can ask for the whole page; nothing tells it that an article is
buried in a whole one.

Before Readability, `<font>` is unwrapped (Readability makes it a `<span>`, which runs a page
wrapped in one into a single paragraph), and a table without a header is layout when a cell holds
a heading, list, quote, `pre`, nested table or more than one paragraph: it becomes its cells in
order, because a Markdown cell can't hold those. One paragraph fits a cell, and Google Docs and
Word put each cell's text in one. A table with a header stays a table: Wikipedia's data tables
hold lists and boxes in their cells.

A site's 429, or 503 with `Retry-After`, is `rate_limited` with the wait it asked for. The reader
does not wait and retry inside the call: the limits seen in use are daily quotas or per-client
limits, which a short wait does not lift and a hosted provider's own address may. A 503 without
`Retry-After` is `unreachable`.

Hosted providers are called only for a direct bot check, empty extract, HTTP 403 or a rate limit.
Robots refusals, invalid or unreachable addresses, missing pages, unsupported types and
oversize bodies are terminal. A hosted provider may see the page URL when it is called;
without fallbacks, the reader does not send the URL to a hosted service.
