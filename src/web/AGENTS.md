# Web

Read [the web contracts](.context/CONTEXT.md) before changing provider errors or page reading.

- Keep `./web`, `./web/chain`, `./web/search` and `./web/testing` free of Node and SDK imports.
- A new provider adds an adapter, not chain logic. Use `createProviderClient` for provider API
  requests. Keep site failures out of provider cooldown.
- Direct page and robots requests share the public dispatcher and redirect checks. Do not
  replace them with a plain fetch. An injected dispatcher is trusted host infrastructure.
