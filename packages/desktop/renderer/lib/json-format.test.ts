import { describe, expect, it } from "vitest";
import { formatJsonCode } from "./json-format";

describe("formatJsonCode", () => {
  it("indents nested values and preserves empty containers", () => {
    expect(formatJsonCode(' {"nested":[{"value":true},[],{}],"missing":null} ')).toBe([
      "{", '  "nested": [', "    {", '      "value": true', "    },", "    [],", "    {}", "  ],", '  "missing": null', "}",
    ].join("\n"));
  });

  it("preserves integer digits, number notation, string escapes and duplicate keys", () => {
    const escaped = String.raw`"保留 \\ \" {,} \u0061 "`;
    const code = `{"id":9007199254740993,"id":-0,"amount":3.2E+2,"note":${escaped}}`;
    expect(formatJsonCode(code)).toBe([
      "{", '  "id": 9007199254740993,', '  "id": -0,', '  "amount": 3.2E+2,', `  "note": ${escaped}`, "}",
    ].join("\n"));
  });

  it("handles primitive values and rejects incomplete or invalid JSON", () => {
    expect(formatJsonCode("  null\n")).toBe("null");
    expect(formatJsonCode('{"id":')).toBeNull();
    expect(formatJsonCode('[1,]')).toBeNull();
  });
});
