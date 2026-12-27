/**
 * An abort ends a provider stream at once with what accumulated, even when the SDK ignores it.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - The envelope, not the attempt driver, builds the `end` for a stop
 */
import { describe, expect, it } from "vitest";
import type { GenerateResult, StreamEvent } from "../domain/index.js";
import { streamProvider } from "./provider-stream.js";

const START: Extract<StreamEvent, { type: "start" }> = { type: "start", model: "m", provider: "p" };

function run(open: () => Promise<AsyncIterable<string>>, signal: AbortSignal) {
  let text = "";
  const stream = streamProvider<string>({
    start: START,
    signal,
    open,
    events: function* (frame) {
      text += frame;
      yield { type: "text.delta", text: frame };
    },
    result: () =>
      ({
        content: text ? [{ type: "text", text }] : [],
        toolCalls: [],
        finishReason: "end_turn",
        usage: { inputTokens: 0, outputTokens: 0 },
        model: "m",
        provider: "p",
      }) satisfies GenerateResult,
  })[Symbol.asyncIterator]();
  return stream;
}

describe("streamProvider abort", () => {
  it("ends with the text so far when the SDK hangs after output", async () => {
    const controller = new AbortController();
    const stream = run(
      async () =>
        (async function* () {
          yield "chapter twelve";
          await new Promise(() => {});
        })(),
      controller.signal,
    );
    await stream.next();
    await stream.next();
    const pending = stream.next();
    controller.abort();
    expect((await pending).value).toMatchObject({
      type: "end",
      result: { content: [{ type: "text", text: "chapter twelve" }] },
    });
  });

  it("ends with an empty result when open() never resolves", async () => {
    const controller = new AbortController();
    const stream = run(() => new Promise(() => {}), controller.signal);
    await stream.next();
    const pending = stream.next();
    controller.abort();
    expect((await pending).value).toMatchObject({ type: "end", result: { content: [] } });
  });

  it("closes the SDK iterator on every exit: abort, error frame, consumer drop", async () => {
    const scripted = (frames: string[], hang: boolean) => {
      const state = { returned: 0 };
      const iterable: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const value = frames.shift();
            if (value !== undefined) return { done: false, value };
            return hang ? new Promise<never>(() => {}) : { done: true, value: undefined };
          },
          return: async () => {
            state.returned++;
            return { done: true, value: undefined };
          },
        }),
      };
      return { state, iterable };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    const hung = scripted(["a"], true);
    const controller = new AbortController();
    const abortStream = run(async () => hung.iterable, controller.signal);
    await abortStream.next();
    await abortStream.next();
    const pending = abortStream.next();
    controller.abort();
    await pending;
    await settle();
    expect(hung.state.returned).toBe(1);

    const dropped = scripted(["a", "b"], false);
    const dropStream = run(async () => dropped.iterable, new AbortController().signal);
    await dropStream.next();
    await dropStream.next();
    await dropStream.return?.();
    await settle();
    expect(dropped.state.returned).toBe(1);

    const failing = scripted(["a"], false);
    let text = "";
    const errStream = streamProvider<string>({
      start: START,
      signal: new AbortController().signal,
      open: async () => failing.iterable,
      events: function* (frame) {
        text += frame;
        yield {
          type: "error",
          message: "boom",
          code: "provider_error",
          retryable: false,
        } as StreamEvent;
      },
      result: () => ({ content: [{ type: "text", text }] }) as unknown as GenerateResult,
    })[Symbol.asyncIterator]();
    await errStream.next();
    expect((await errStream.next()).value).toMatchObject({ type: "error" });
    expect((await errStream.next()).done).toBe(true);
    await settle();
    expect(failing.state.returned).toBe(1);
  });
});

describe("streamProvider cut streams and refusedAtOpen", () => {
  it("turns a stream that ends without a finish reason into a retryable network_error", async () => {
    let text = "";
    const events: StreamEvent[] = [];
    for await (const event of streamProvider<string>({
      start: START,
      signal: undefined,
      open: async () =>
        (async function* () {
          yield "partial";
        })(),
      events: function* (frame) {
        text += frame;
        yield { type: "text.delta", text: frame };
      },
      result: () => ({
        content: text ? [{ type: "text", text }] : [],
        toolCalls: [],
        finishReason: null,
        usage: { inputTokens: 0, outputTokens: 0 },
        model: "m",
        provider: "p",
      }),
    })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      type: "error",
      code: "network_error",
      message: "the model stream ended before its stop",
      retryable: true,
      result: {
        content: [{ type: "text", text: "partial" }],
        finishReason: "error",
      },
    });

    const emptyEvents: StreamEvent[] = [];
    for await (const event of streamProvider<string>({
      start: START,
      signal: undefined,
      open: async () => (async function* () {})(),
      events: function* () {},
      result: () => ({
        content: [],
        toolCalls: [],
        finishReason: null,
        usage: { inputTokens: 0, outputTokens: 0 },
        model: "m",
        provider: "p",
      }),
    })) {
      emptyEvents.push(event);
    }
    const emptyError = emptyEvents.at(-1);
    expect(emptyError).toMatchObject({
      type: "error",
      code: "network_error",
      message: "the model stream ended before its stop",
      retryable: true,
    });
    expect("result" in (emptyError ?? {})).toBe(false);
  });

  it("sets refusedAtOpen only when open() fails with an HTTP status", async () => {
    const collect = async (
      open: () => Promise<AsyncIterable<string>>,
    ): Promise<StreamEvent | undefined> => {
      let last: StreamEvent | undefined;
      for await (const event of streamProvider<string>({
        start: START,
        signal: undefined,
        open,
        events: function* () {},
        result: () => ({
          content: [],
          toolCalls: [],
          finishReason: null,
          usage: { inputTokens: 0, outputTokens: 0 },
          model: "m",
          provider: "p",
        }),
      })) {
        last = event;
      }
      return last;
    };

    const httpOpen = await collect(async () => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    expect(httpOpen).toMatchObject({
      type: "error",
      code: "rate_limited",
      refusedAtOpen: true,
    });

    const networkOpen = await collect(async () => {
      throw new TypeError("fetch failed");
    });
    expect(networkOpen).toMatchObject({ type: "error", code: "network_error" });
    expect("refusedAtOpen" in (networkOpen ?? {})).toBe(false);

    const midStream = await collect(async () =>
      (async function* () {
        yield "a";
        throw Object.assign(new Error("upstream reset"), { status: 502 });
      })(),
    );
    expect(midStream).toMatchObject({ type: "error", code: "server_error" });
    expect("refusedAtOpen" in (midStream ?? {})).toBe(false);
  });

  it("invokes onProgress for every provider frame including non-emitting ones", async () => {
    let progressCalls = 0;
    const events: StreamEvent[] = [];
    for await (const event of streamProvider<string>({
      start: START,
      signal: undefined,
      onProgress: () => {
        progressCalls++;
      },
      open: async () =>
        (async function* () {
          yield "silent-frame-1";
          yield "silent-frame-2";
          yield "text-frame";
        })(),
      events: function* (frame) {
        if (frame === "text-frame") yield { type: "text.delta", text: "ok" };
      },
      result: () => ({
        content: [{ type: "text", text: "ok" }],
        toolCalls: [],
        finishReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
        model: "m",
        provider: "p",
      }),
    })) {
      events.push(event);
    }
    expect(progressCalls).toBe(3);
    expect(events.at(-1)).toMatchObject({ type: "end" });
  });
});
