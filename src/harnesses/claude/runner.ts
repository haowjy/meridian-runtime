import type { AgentRunner, RuntimeEvent } from "../../loop/index.js";
import { type ExecChunk, SandboxEndedError } from "../../sandbox/index.js";
import { type ClaudeStreamParser, createClaudeStreamParser } from "./parse-stream.js";
import type { ClaudeRunInput, ClaudeRunOutcome } from "./types.js";

const DEFAULT_DISALLOWED_TOOLS = ["Edit", "Write", "Read", "Bash", "Agent", "Task"];
const DEFAULT_TIMEOUT_SECONDS = 600;
const STDERR_TAIL = 2_000;

/** Runs unmodified `claude -p` in the input's sandbox, as one `AgentRunner` turn. */
export function createClaudeHarnessRunner(): AgentRunner<ClaudeRunInput, ClaudeRunOutcome> {
  return { kind: "claude", run: runClaude };
}

async function runClaude(input: ClaudeRunInput): Promise<ClaudeRunOutcome> {
  const emit = async (event: RuntimeEvent) => {
    await input.events?.emit(event);
  };
  const parser = createClaudeStreamParser();
  let stderr = "";
  let sawChunk = false;
  let exit: number | { error: unknown } | undefined;

  await emit({ type: "phase", phase: "generating" });
  const output = input.sandbox
    .exec(
      {
        ...claudeCommand(input),
        timeoutSeconds: input.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      },
      input.signal,
    )
    [Symbol.asyncIterator]();
  try {
    while (exit === undefined) {
      let next: IteratorResult<ExecChunk>;
      try {
        next = await output.next();
      } catch (error) {
        exit = { error };
        break;
      }
      if (next.done) break;
      sawChunk = true;
      const chunk = next.value;
      if (chunk.type === "exit") exit = chunk.code;
      else if (chunk.type === "stderr") stderr = (stderr + chunk.data).slice(-STDERR_TAIL);
      else for (const event of parser.push(chunk.data)) await emit(event);
    }
  } finally {
    // A sink failure leaves the loop early: this stops the command.
    await output.return?.();
  }
  for (const event of parser.end()) await emit(event);

  const ending = settle(parser, exit, sawChunk, stderr, input.signal);
  const sessionId = parser.sessionId;
  const externalSessionRef =
    ending.status === "ok" && sessionId
      ? { harness: "claude", sessionId, throughTurnId: input.turnId }
      : undefined;
  await emit({
    type: "turn.completed",
    turnId: input.turnId,
    runnerKind: "claude",
    ...(externalSessionRef ? { externalSessionRef } : {}),
  });
  await emit({ type: "run.ended", ...ending });
  return {
    ...ending,
    ...(sessionId ? { sessionId } : {}),
    ...(externalSessionRef ? { externalSessionRef } : {}),
  };
}

type Ending = Pick<ClaudeRunOutcome, "status" | "finishReason" | "error">;

function settle(
  parser: ClaudeStreamParser,
  exit: number | { error: unknown } | undefined,
  sawChunk: boolean,
  stderr: string,
  signal: AbortSignal | undefined,
): Ending {
  const failed = (code: string, message: string): Ending => ({
    status: "error",
    error: { code, message },
  });
  if (signal?.aborted && exit !== 0) return { status: "cancelled" };
  if (typeof exit === "object") {
    const { error } = exit;
    const code =
      !sawChunk && error instanceof SandboxEndedError ? "sandbox_ended" : "sandbox_error";
    return failed(code, error instanceof Error ? error.message : String(error));
  }
  if (exit === 124) return failed("timeout", "claude ran past its timeout");
  const result = parser.result;
  if (result?.isError) return failed(result.subtype || "claude_error", result.text);
  if (exit !== 0) return failed("exit", `claude exited with ${exit}: ${stderr.trim()}`);
  if (!result) return failed("no_result", "claude exited without a result");
  return { status: "ok", finishReason: result.stopReason };
}

/** The shell command, its variables, and stdin. Every argument is quoted; the prompt goes in on stdin. */
function claudeCommand(input: ClaudeRunInput): {
  command: string;
  env: Record<string, string>;
  stdin: string;
} {
  const disallowed =
    input.disallowedTools ?? (input.tools !== undefined ? [] : DEFAULT_DISALLOWED_TOOLS);
  const args = [
    input.binary ?? "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(input.bare ? ["--bare"] : []),
    ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : []),
    ...(input.forkSession ? ["--fork-session"] : []),
    ...(input.tools !== undefined ? ["--tools", input.tools] : []),
    ...(input.permissionMode ? ["--permission-mode", input.permissionMode] : []),
    ...(input.allowedTools?.length ? ["--allowedTools", input.allowedTools.join(",")] : []),
    ...(disallowed.length ? ["--disallowedTools", disallowed.join(",")] : []),
    ...(input.mcpConfigPath ? ["--mcp-config", input.mcpConfigPath, "--strict-mcp-config"] : []),
    ...(input.appendSystemPrompt ? ["--append-system-prompt", input.appendSystemPrompt] : []),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
  ];
  const prompt = input.priorConversation
    ? `${input.priorConversation}\n\n${input.prompt}`
    : input.prompt;
  return {
    command: `cd ${quote(input.cwd)} && exec ${args.map(quote).join(" ")}`,
    env: {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...input.env,
      CLAUDE_CONFIG_DIR: input.cliConfigDir,
      HOME: input.mountHomeDir,
    },
    stdin: prompt,
  };
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
