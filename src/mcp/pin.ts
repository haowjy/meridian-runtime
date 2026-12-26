import type { JsonObject, Listing, Pin, PinnedTool, PinProblem } from "./types.js";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function toolProblem(
  tool: JsonObject,
): { kind: "invalid_tool" | "task_required"; text: string } | undefined {
  const invalid = (text: string) => ({ kind: "invalid_tool" as const, text });
  if (typeof tool.name !== "string" || tool.name === "") return invalid("it has no name");
  const schema = tool.inputSchema;
  if (!isObject(schema) || schema.type !== "object")
    return invalid("its inputSchema is not an object schema");
  if (tool.description !== undefined && typeof tool.description !== "string")
    return invalid("its description is not a string");
  const execution = tool.execution;
  if (isObject(execution) && execution.taskSupport === "required")
    return {
      kind: "task_required",
      text: "it needs MCP's task protocol, which this client does not speak",
    };
  return undefined;
}

/** Keeps the named tools, exactly as the server listed them, or says what cannot be offered. */
export function pin(
  listing: Listing,
  choose: { tools: string[]; pinnedAt: string },
): { pin: Pin } | { problems: PinProblem[] } {
  const problems: PinProblem[] = [];
  const tools: PinnedTool[] = [];
  const chosen = new Set<string>();
  for (const name of choose.tools) {
    if (chosen.has(name)) {
      problems.push({
        tool: name,
        problem: "duplicate_choice",
        message: `"${name}" is chosen twice`,
      });
      continue;
    }
    chosen.add(name);
    const listed = listing.tools.find((tool) => isObject(tool) && tool.name === name);
    if (!listed) {
      problems.push({
        tool: name,
        problem: "not_listed",
        message: `the server does not list "${name}"`,
      });
      continue;
    }
    const problem = toolProblem(listed);
    if (problem) {
      problems.push({
        tool: name,
        problem: problem.kind,
        message: `"${name}" cannot be offered: ${problem.text}`,
      });
      continue;
    }
    tools.push({ name, listed });
  }
  if (problems.length > 0) return { problems };
  const { server, protocolVersion, instructions } = listing;
  return {
    pin: {
      format: 1,
      server: { name: server.name, version: server.version, protocolVersion },
      pinnedAt: choose.pinnedAt,
      ...(instructions === undefined ? {} : { instructions }),
      tools,
    },
  };
}
