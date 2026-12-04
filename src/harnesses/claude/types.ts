import type { ExternalSessionRef, RuntimeEventSink } from "../../loop/index.js";
import type { Sandbox } from "../../sandbox/index.js";

/** Paths are the sandbox's, as its commands see them. */
export interface ClaudeRunInput {
  sandbox: Sandbox;
  /** The assistant turn this run writes; a clean run's session ends at it. */
  turnId: string;
  prompt: string;
  /** Where `claude` starts: the workspace. */
  cwd: string;
  /** `CLAUDE_CONFIG_DIR`: the CLI's login and settings. Never the same directory as `mountHomeDir`. */
  cliConfigDir: string;
  /** `HOME`: what the agent reads as home (spaces, `~/.mars`, `~/.meridian`). */
  mountHomeDir: string;
  /** Passed with `--strict-mcp-config`, so the CLI loads no other MCP server. */
  mcpConfigPath?: string;
  /** Default: `Edit`, `Write`, `Read`, `Bash`, `Agent`, `Task`; the host's MCP tools replace them. */
  disallowedTools?: readonly string[];
  appendSystemPrompt?: string;
  model?: string;
  effort?: string;
  /** From `resolveRunnerStart`'s `resume` decision. */
  resumeSessionId?: string;
  /** `projectHistoryForRunner`'s external text, put before the prompt. */
  priorConversation?: string;
  /** Extra variables, such as `ANTHROPIC_API_KEY` or a proxy URL. */
  env?: Record<string, string>;
  /** Default: `claude`. */
  binary?: string;
  /** Default: 600. */
  timeoutSeconds?: number;
  events?: RuntimeEventSink;
  signal?: AbortSignal;
}

export interface ClaudeRunOutcome {
  status: "ok" | "cancelled" | "error";
  /** The CLI's session, when it reported one, whatever the status. */
  sessionId?: string;
  /** Set only when the run completed: the session is safe to resume from `turnId`. */
  externalSessionRef?: ExternalSessionRef;
  finishReason?: string | null;
  error?: { code: string; message: string };
}
