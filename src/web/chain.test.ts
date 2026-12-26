import { describe, expect, it } from "vitest";
import { CooldownTracker, runFallbackChain } from "./chain.js";
import { type ProviderAttempt, WebProviderError, type WebProviderErrorKind } from "./index.js";
import { createSearchChain } from "./search/index.js";
import { createFakeSearchProvider } from "./testing.js";

const result = { title: "Fallback", url: "https://example.com", snippet: "" };

function chain(
  primary: () => Promise<(typeof result)[]>,
  opts: { now?: () => number; onAttempt?: (attempt: ProviderAttempt) => void } = {},
) {
  return createSearchChain(
    [
      createFakeSearchProvider(primary, "first"),
      createFakeSearchProvider(async () => [result], "second"),
    ],
    opts,
  );
}

describe("fallback chain", () => {
  it("returns empty results from the first provider as a success", async () => {
    const reported: ProviderAttempt[] = [];
    const { search } = chain(async () => [], { onAttempt: (attempt) => reported.push(attempt) });
    expect(await search({ query: "test" })).toMatchObject({
      kind: "found",
      provider: "first",
      results: [],
    });
    expect(reported).toMatchObject([{ provider: "first", outcome: "success" }]);
  });

  it.each([
    ["rate_limited", 73_000, 73_000],
    ["rate_limited", undefined, 60_000],
    ["quota_exhausted", undefined, 900_000],
    ["auth_failed", undefined, 900_000],
  ] as const)(
    "walks priority order and cools %s down for %sms",
    async (kind, retryAfterMs, until) => {
      let time = 0;
      const reported: ProviderAttempt[] = [];
      const { search } = chain(
        async () => {
          throw new WebProviderError(kind, "primary failed", retryAfterMs);
        },
        { now: () => time, onAttempt: (attempt) => reported.push(attempt) },
      );

      expect(await search({ query: "test" })).toMatchObject({
        kind: "found",
        provider: "second",
        results: [result],
      });
      expect(reported.splice(0)).toMatchObject([
        { provider: "first", errorKind: kind },
        { provider: "second", outcome: "success" },
      ]);
      time = until - 1;
      await search({ query: "test" });
      expect(reported.splice(0).map(({ provider }) => provider)).toEqual(["second"]);
      time = until;
      await search({ query: "test" });
      expect(reported.map(({ provider }) => provider)).toEqual(["first", "second"]);
    },
  );

  it("only cools down after three consecutive transient failures", async () => {
    let kind: WebProviderErrorKind = "transient";
    let time = 0;
    const reported: string[] = [];
    const { search } = chain(
      async () => {
        throw new WebProviderError(kind, "primary failed");
      },
      { now: () => time, onAttempt: ({ provider }) => reported.push(provider) },
    );
    const providers = async () => {
      await search({ query: "test" });
      return reported.splice(0);
    };
    expect(await providers()).toEqual(["first", "second"]);
    expect(await providers()).toEqual(["first", "second"]);
    kind = "bad_request";
    expect(await providers()).toEqual(["first", "second"]);
    kind = "transient";
    for (let i = 0; i < 3; i++) expect(await providers()).toEqual(["first", "second"]);
    time = 29_999;
    expect(await providers()).toEqual(["second"]);
    time++;
    expect(await providers()).toEqual(["first", "second"]);
  });

  it("probes only the provider due back first when all providers are cooling down", async () => {
    const cooldowns = new CooldownTracker(() => 0);
    const providers = [{ id: "first" }, { id: "second" }];
    cooldowns.failed("first", new WebProviderError("auth_failed", "key"));
    cooldowns.failed("second", new WebProviderError("rate_limited", "retry"));
    const call = async () => {
      throw new WebProviderError("transient", "failure");
    };
    const reported: ProviderAttempt[] = [];
    expect(
      await runFallbackChain(providers, call, {
        cooldowns,
        onAttempt: (attempt) => reported.push(attempt),
      }),
    ).toMatchObject({ kind: "unavailable" });
    expect(reported).toMatchObject([{ provider: "second", errorKind: "transient" }]);
  });

  it("falls back when a provider aborts without the caller canceling", async () => {
    const reported: ProviderAttempt[] = [];
    const { search } = chain(
      async () => {
        throw new DOMException("Provider aborted its own request", "AbortError");
      },
      { onAttempt: (attempt) => reported.push(attempt) },
    );
    expect(await search({ query: "test" }, new AbortController().signal)).toMatchObject({
      kind: "found",
      provider: "second",
      results: [result],
    });
    expect(reported).toMatchObject([
      { provider: "first", outcome: "error", errorKind: "transient" },
      { provider: "second", outcome: "success" },
    ]);
  });

  it("stops for an already aborted signal and interrupts an in-flight provider", async () => {
    const controller = new AbortController();
    const reported: ProviderAttempt[] = [];
    const { search } = chain(async () => new Promise(() => {}), {
      onAttempt: (attempt) => reported.push(attempt),
    });
    const started = search({ query: "test" }, controller.signal);
    controller.abort();
    expect(await started).toMatchObject({ kind: "unavailable" });
    expect(reported.splice(0)).toMatchObject([{ provider: "first", errorKind: "aborted" }]);
    expect(await search({ query: "test" }, controller.signal)).toMatchObject({
      kind: "unavailable",
    });
    expect(reported).toEqual([]);
  });
});
