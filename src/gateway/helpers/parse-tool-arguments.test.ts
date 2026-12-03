import { expect, it } from "vitest";
import * as gateway from "../index.js";
import { parseToolCallArguments } from "./parse-tool-arguments.js";

it("parses strict JSON, repairs malformed objects, and refuses non-objects or unrepairable input", () => {
  expect(parseToolCallArguments(undefined)).toEqual({ ok: true, arguments: {} });
  expect(parseToolCallArguments('{"count":2,"flags":[true,null]}')).toEqual({
    ok: true,
    arguments: { count: 2, flags: [true, null] },
  });
  expect(parseToolCallArguments('{"in": 6c4a}')).toEqual({ ok: true, arguments: { in: "6c4a" } });
  for (const raw of ["[]", "null", '"scalar"']) {
    expect(parseToolCallArguments(raw)).toEqual({
      ok: false,
      raw,
      message: "Tool arguments must be a JSON object",
    });
  }
  expect(parseToolCallArguments("}{")).toMatchObject({ ok: false, raw: "}{" });
});

it("previews live strings and nested values across arbitrary chunk boundaries", () => {
  const parser = new gateway.StreamingJsonParser();
  expect(parser.append('{"wr')).toEqual({});
  expect(parser.append('ite":{"body":"one\\')).toEqual({ write: { body: "one" } });
  expect(parser.append("n\\uD8")).toEqual({ write: { body: "one\n" } });
  expect(parser.append('3D\\uDE00\\"two')).toEqual({ write: { body: 'one\n😀"two' } });
  expect(parser.append('","opts":[-1.2e')).toEqual({ write: { body: 'one\n😀"two', opts: [] } });
  expect(parser.append("+3,tr")).toEqual({ write: { body: 'one\n😀"two', opts: [-1200] } });
  expect(parser.append('ue,null,false,{"__proto__":{"plain":1}}]}}')).toEqual(
    JSON.parse(
      '{"write":{"body":"one\\n😀\\"two","opts":[-1200,true,null,false,{"__proto__":{"plain":1}}]}}',
    ),
  );
});

it("keeps the valid preview if an object becomes malformed and never previews a non-object root", () => {
  const parser = new gateway.StreamingJsonParser();
  expect(parser.append('{"good":1,"bad":"abc\\q')).toEqual({ good: 1, bad: "abc" });
  expect(parser.append('","later":2}')).toEqual({ good: 1, bad: "abc" });
  expect(new gateway.StreamingJsonParser().append('[{"not":"an object"}]')).toEqual({});
});
