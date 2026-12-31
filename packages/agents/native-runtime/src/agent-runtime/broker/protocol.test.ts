import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { onBrokerLine, runOverridesParam } from "./protocol.js";

it.each(["self", "delegate"])("carries the native Bot %s tool scope through admission", allowBotTools => {
  expect(runOverridesParam({ runOverrides: { allowBotTools } })).toEqual({ allowBotTools });
});

describe("broker line framing", () => {
  it("preserves split UTF-8 characters, ignores blank lines and waits for the final newline", () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    onBrokerLine(stream, line => lines.push(line));
    const input = Buffer.from(' \r\n  {"text":"会话🌲"}\r\n{"id":2}\n{"id":3}');
    for (const byte of input) stream.write(Buffer.from([byte]));
    expect(lines).toEqual(['{"text":"会话🌲"}', '{"id":2}']);
    stream.end("\n");
    expect(lines.at(-1)).toBe('{"id":3}');
  });

  it("delivers a multi-megabyte response once and preserves subsequent frames in the same chunk", () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    onBrokerLine(stream, line => lines.push(line));
    const part = "测试".repeat(1024);
    stream.write('{"body":"');
    for (let i = 0; i < 512; i++) stream.write(part);
    expect(lines).toHaveLength(0);
    stream.end('"}\n{"id":1}\n\n{"id":2}\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]).body).toBe(part.repeat(512));
    expect(lines.slice(1)).toEqual(['{"id":1}', '{"id":2}']);
  });

  it("stops reading coalesced lines after the request client closes the socket", () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    onBrokerLine(stream, line => { lines.push(line); stream.destroy(); });
    stream.write('{"id":1}\n{"id":2}\n');
    expect(lines).toEqual(['{"id":1}']);
  });
});
