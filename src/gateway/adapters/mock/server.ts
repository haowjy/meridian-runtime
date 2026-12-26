/**
 * Mock OpenAI-compatible HTTP server: a local Chat Completions endpoint (stream
 * + non-stream) for tests and offline dev so the gateway can run without a real
 * provider. A queued script step answers a call first, then the default response.
 */
import { createServer, type Server } from "node:http";
import type { MockModelDefaultResponse } from "../../mock-script.js";
import { writeMockResponse } from "./response.js";
import type { MockScriptQueue } from "./script-queue.js";

/** OpenAI Chat Completions request body (subset). */
interface ChatCompletionRequest {
  model?: string;
  messages?: Array<{ role: string; content?: unknown }>;
  stream?: boolean;
  response_format?: unknown;
  tools?: Array<{ type: string; function?: { name: string } }>;
}

export interface MockOpenAIServer {
  baseUrl: string;
  port: number;
  requestCount: () => number;
  close: () => Promise<void>;
}

function readJsonBody(req: import("node:http").IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

// Match the planner's three-byte heuristic on the wire input, not transport options.
// This is synthetic usage, but must grow with history so compaction probes stay reachable.
function inputTokens(body: ChatCompletionRequest): number {
  return Math.ceil(
    Buffer.byteLength(
      JSON.stringify({
        messages: body.messages ?? [],
        tools: body.tools ?? [],
        responseFormat: body.response_format ?? null,
      }),
      "utf8",
    ) / 3,
  );
}

function messageContentText(message: { role?: string; content?: unknown } | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "object" && part !== null && "text" in part) {
          return String((part as { text?: string }).text ?? "");
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function lastUserMessageText(messages: ChatCompletionRequest["messages"]): string {
  if (!messages?.length) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return messageContentText(messages[i]);
    }
  }
  return "";
}

/**
 * In-process OpenAI-compatible mock for `/v1/chat/completions` (SSE).
 * Exercises the real openai-compatible adapter pipeline in dev and tests.
 */
export function createMockOpenAICompatibleServer(options?: {
  script?: MockScriptQueue;
  defaultResponse?: MockModelDefaultResponse;
}): Promise<MockOpenAIServer> {
  return new Promise((resolve, reject) => {
    let requestCount = 0;
    const server: Server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }

      const requestNumber = ++requestCount;

      try {
        const body = (await readJsonBody(req)) as ChatCompletionRequest;
        const promptTokens = inputTokens(body);
        const id = `chatcmpl-mock-${requestNumber}`;
        const model = body.model ?? "mock-llm-v1";
        const step = options?.script?.take(lastUserMessageText(body.messages)) ??
          options?.defaultResponse ?? { text: "This is a mock reply." };
        writeMockResponse(res, {
          id,
          model,
          stream: body.stream === true,
          step,
          requestCount: requestNumber,
          promptTokens,
        });
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("mock server failed to bind"));
        return;
      }
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requestCount: () => requestCount,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()));
          }),
      });
    });
  });
}
