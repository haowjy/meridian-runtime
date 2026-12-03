import type { JsonValue } from "../shapes/index.js";

type JsonObject = Record<string, JsonValue>;
type Frame =
  | {
      kind: "object";
      value: JsonObject;
      next: "firstKey" | "key" | "colon" | "value" | "end";
      key: string;
    }
  | { kind: "array"; value: JsonValue[]; next: "firstValue" | "value" | "end" };
type StringToken = {
  kind: "string";
  text: string;
  escape: string;
  write: (text: string) => void;
  preview: boolean;
};
type Token = StringToken | { kind: "scalar"; text: string; write: (value: JsonValue) => void };

const ESCAPES = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
const HEX = /^[0-9a-fA-F]$/;
const SPACE = /^[ \t\n\r]$/;
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

function readStringCharacter(token: StringToken, char: string): boolean {
  if (token.escape === "\\") {
    if (char === "u") {
      token.escape += char;
    } else {
      const decoded = ESCAPES.get(char);
      if (decoded === undefined) return false;
      token.text += decoded;
      token.escape = "";
    }
  } else if (token.escape) {
    if (!HEX.test(char)) return false;
    token.escape += char;
    if (token.escape.length === 6) {
      token.text += String.fromCharCode(Number.parseInt(token.escape.slice(2), 16));
      token.escape = "";
    }
  } else if (char === "\\") {
    token.escape = char;
  } else if (char < " ") {
    return false;
  } else {
    token.text += char;
  }
  return true;
}

function scalarValue(text: string): JsonValue | undefined {
  if (text === "null") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  return NUMBER.test(text) ? Number(text) : undefined;
}

/**
 * Incremental, best-effort preview of one tool's JSON object. append() returns a live view
 * (including nested containers and open strings), not a snapshot. Read it without mutating it.
 * Stops at malformed input; use parseToolCallArguments on the final raw text for repair/validation.
 */
export class StreamingJsonParser {
  #object: JsonObject = {};
  #frames: Frame[] = [];
  #token: Token | undefined;
  #started = false;
  #stopped = false;

  append(delta: string): Readonly<JsonObject> {
    for (let i = 0; i < delta.length && !this.#stopped; i++) {
      if (!this.#read(delta[i])) this.#stopped = true;
    }
    if (this.#token?.kind === "string" && this.#token.preview) this.#token.write(this.#token.text);
    if (this.#stopped) this.#token = undefined;
    return this.#object;
  }

  #read(char: string): boolean {
    const token = this.#token;
    if (token?.kind === "string") {
      if (char !== '"' || token.escape) return readStringCharacter(token, char);
      this.#token = undefined;
      token.write(token.text);
      return true;
    }

    if (token?.kind === "scalar") {
      if (!SPACE.test(char) && char !== "," && char !== "]" && char !== "}") {
        token.text += char;
        return true;
      }
      this.#token = undefined;
      const value = scalarValue(token.text);
      if (value === undefined) return false;
      token.write(value);
      // The delimiter also belongs to the surrounding container.
    }

    if (SPACE.test(char)) return true;
    if (!this.#started) {
      if (char !== "{") return false;
      this.#started = true;
      this.#frames.push({ kind: "object", value: this.#object, next: "firstKey", key: "" });
      return true;
    }

    const frame = this.#frames.at(-1);
    if (!frame) return false;
    const closing = frame.kind === "array" ? "]" : "}";
    if (
      char === closing &&
      (frame.next === "end" || frame.next === "firstKey" || frame.next === "firstValue")
    ) {
      this.#frames.pop();
      return true;
    }

    switch (frame.next) {
      case "firstKey":
      case "key":
        if (char !== '"') return false;
        this.#token = {
          kind: "string",
          text: "",
          escape: "",
          preview: false,
          write: (key) => {
            frame.key = key;
            frame.next = "colon";
          },
        };
        return true;
      case "colon":
        if (char !== ":") return false;
        frame.next = "value";
        return true;
      case "end":
        if (char !== ",") return false;
        frame.next = frame.kind === "array" ? "value" : "key";
        return true;
      case "firstValue":
      case "value":
        return this.#startValue(frame, char);
    }
  }

  #startValue(frame: Frame, char: string): boolean {
    if (char === '"') {
      this.#token = {
        kind: "string",
        text: "",
        escape: "",
        preview: true,
        write: this.#writeValue(frame),
      };
    } else if (char === "{") {
      const value: JsonObject = {};
      this.#writeValue(frame)(value);
      this.#frames.push({ kind: "object", value, next: "firstKey", key: "" });
    } else if (char === "[") {
      const value: JsonValue[] = [];
      this.#writeValue(frame)(value);
      this.#frames.push({ kind: "array", value, next: "firstValue" });
    } else if (/^[-0-9tfn]$/.test(char)) {
      this.#token = { kind: "scalar", text: char, write: this.#writeValue(frame) };
    } else {
      return false;
    }
    return true;
  }

  #writeValue(frame: Frame): (value: JsonValue) => void {
    frame.next = "end";
    if (frame.kind === "array") {
      const index = frame.value.length;
      return (value) => {
        frame.value[index] = value;
      };
    }
    const { key, value: container } = frame;
    // JSON keys such as "__proto__" are own data properties, never setters.
    return (value) =>
      Object.defineProperty(container, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
}
