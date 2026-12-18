import { describe, expect, it, vi } from "vitest";
import {
  FrameDecoder,
  FrameError,
  INTERNAL_ERROR,
  PARSE_ERROR,
  encodeFrame,
  runStdioTransport,
  type DecodedFrame,
  type MessageHandler,
} from "../src/stdio_transport.js";

const encoder = new TextEncoder();

function framed(body: string): string {
  return `Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`;
}

function messages(frames: DecodedFrame[]): unknown[] {
  return frames.map((frame) => (frame.kind === "message" ? frame.message : frame.error.code));
}

class FakeInput {
  private dataListeners = new Set<(chunk: string | Uint8Array) => void>();
  private endListeners = new Set<() => void>();

  on(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).add(listener);
  }

  off(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).delete(listener);
  }

  emit(chunk: string | Uint8Array): void {
    for (const listener of this.dataListeners) listener(chunk);
  }

  end(): void {
    for (const listener of [...this.endListeners]) listener();
  }

  get listenerCount(): number {
    return this.dataListeners.size + this.endListeners.size;
  }
}

function fakeIo() {
  const input = new FakeInput();
  const writes: string[] = [];
  const output = { write: (chunk: string) => writes.push(chunk) };
  return { input, output, writes };
}

const echo: MessageHandler = (message) => {
  const { id } = message as { id?: unknown };
  return id === undefined ? undefined : { jsonrpc: "2.0", id, result: message };
};

describe("FrameDecoder: NDJSON", () => {
  it("decodes one message per line, including CRLF lines", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push('{"id":1}\n{"id":2}\r\n');
    expect(frames).toEqual([
      { kind: "message", message: { id: 1 }, framing: "ndjson" },
      { kind: "message", message: { id: 2 }, framing: "ndjson" },
    ]);
  });

  it("buffers partial lines across chunks", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push('{"id":')).toEqual([]);
    expect(messages(decoder.push('7}\n{"id"'))).toEqual([{ id: 7 }]);
    expect(messages(decoder.push(":8}\n"))).toEqual([{ id: 8 }]);
  });

  it("skips blank lines", () => {
    const decoder = new FrameDecoder();
    expect(messages(decoder.push('\n\r\n   \n{"id":1}\n\n'))).toEqual([{ id: 1 }]);
  });

  it("reports malformed JSON and keeps decoding later lines", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push('{bad\n{"id":2}\n');
    expect(messages(frames)).toEqual(["invalid_json", { id: 2 }]);
    const [first] = frames;
    expect(first.kind === "error" && first.error).toBeInstanceOf(FrameError);
    expect(first.kind === "error" && first.error.framing).toBe("ndjson");
  });

  it("flushes a trailing unterminated line at end of input", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push('{"id":3}')).toEqual([]);
    expect(messages(decoder.end())).toEqual([{ id: 3 }]);
  });

  it("returns nothing at end of input when only whitespace remains", () => {
    const decoder = new FrameDecoder();
    decoder.push("  ");
    expect(decoder.end()).toEqual([]);
  });

  it("reports a malformed trailing line at end of input", () => {
    const decoder = new FrameDecoder();
    decoder.push("{oops");
    expect(messages(decoder.end())).toEqual(["invalid_json"]);
  });

  it("rejects oversized lines and resynchronises at the next newline", () => {
    const decoder = new FrameDecoder({ maxMessageBytes: 10 });
    expect(messages(decoder.push('"0123456789abc"\n{"id":1}\n'))).toEqual(["message_too_large", { id: 1 }]);
  });

  it("rejects an oversized unterminated line without buffering it", () => {
    const decoder = new FrameDecoder({ maxMessageBytes: 10 });
    expect(messages(decoder.push('"0123456789abc'))).toEqual(["message_too_large"]);
    expect(decoder.push("more junk")).toEqual([]);
    expect(messages(decoder.push('tail"\n{"id":2}\n'))).toEqual([{ id: 2 }]);
    expect(decoder.end()).toEqual([]);
  });
});

describe("FrameDecoder: Content-Length", () => {
  it("decodes a header-framed message", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(framed('{"id":1}'))).toEqual([
      { kind: "message", message: { id: 1 }, framing: "content-length" },
    ]);
  });

  it("counts Content-Length in UTF-8 bytes, not characters", () => {
    const decoder = new FrameDecoder();
    const body = JSON.stringify({ text: "héllo ✓ 🚀" });
    expect(messages(decoder.push(framed(body)))).toEqual([{ text: "héllo ✓ 🚀" }]);
  });

  it("reassembles a frame split byte by byte, including inside multi-byte characters", () => {
    const decoder = new FrameDecoder();
    const bytes = encoder.encode(framed(JSON.stringify({ text: "✓🚀" })));
    const frames: DecodedFrame[] = [];
    for (const byte of bytes) frames.push(...decoder.push(Uint8Array.of(byte)));
    expect(messages(frames)).toEqual([{ text: "✓🚀" }]);
  });

  it("decodes back-to-back frames in a single chunk", () => {
    const decoder = new FrameDecoder();
    expect(messages(decoder.push(framed('{"id":1}') + framed('{"id":2}')))).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("accepts case-insensitive names, extra headers and bare LF separators", () => {
    const decoder = new FrameDecoder();
    const body = '{"id":5}';
    const chunk = `content-type: application/json\ncontent-length:${body.length}\n\n${body}`;
    expect(messages(decoder.push(chunk))).toEqual([{ id: 5 }]);
  });

  it("mixes header-framed and NDJSON messages on one stream", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push(`${framed('{"id":1}')}\r\n{"id":2}\n${framed('{"id":3}')}`);
    expect(frames.map((frame) => frame.kind === "message" && frame.framing)).toEqual([
      "content-length",
      "ndjson",
      "content-length",
    ]);
    expect(messages(frames)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("waits for the rest of the body before decoding", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push('Content-Length: 8\r\n\r\n{"id"')).toEqual([]);
    expect(messages(decoder.push(":1}"))).toEqual([{ id: 1 }]);
  });

  it("reports a missing Content-Length and recovers on the next frame", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push(`Content-Type: application/json\r\n\r\n${framed('{"id":2}')}`);
    expect(messages(frames)).toEqual(["missing_content_length", { id: 2 }]);
  });

  it.each(["abc", "-1", "1.5", ""])("rejects Content-Length %j", (value) => {
    const decoder = new FrameDecoder();
    expect(messages(decoder.push(`Content-Length: ${value}\r\n\r\n`))).toEqual(["invalid_header"]);
  });

  it("rejects conflicting duplicate Content-Length headers", () => {
    const decoder = new FrameDecoder();
    expect(messages(decoder.push("Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}"))).toEqual(["invalid_header"]);
  });

  it("rejects header lines without a colon", () => {
    const decoder = new FrameDecoder();
    expect(messages(decoder.push("Content-Length 2\r\n\r\n"))).toEqual(["invalid_header"]);
  });

  it("reports malformed JSON bodies with content-length framing", () => {
    const decoder = new FrameDecoder();
    const [frame] = decoder.push(framed("{nope}"));
    expect(frame.kind === "error" && [frame.error.code, frame.error.framing]).toEqual([
      "invalid_json",
      "content-length",
    ]);
  });

  it("skips the body of an oversized message, even across chunks", () => {
    const decoder = new FrameDecoder({ maxMessageBytes: 4 });
    expect(messages(decoder.push('Content-Length: 12\r\n\r\n"abc'))).toEqual(["message_too_large"]);
    expect(messages(decoder.push(`defghij"${framed("[]")}`))).toEqual([[]]);
  });

  it("rejects a header block that exceeds the size limit", () => {
    const decoder = new FrameDecoder({ maxHeaderBytes: 32 });
    expect(messages(decoder.push(`Content-Length: 2\r\nX-Pad: ${"x".repeat(40)}`))).toEqual(["invalid_header"]);
    expect(messages(decoder.push('{"id":1}\n'))).toEqual([{ id: 1 }]);
  });

  it("reports a truncated frame at end of input", () => {
    const decoder = new FrameDecoder();
    decoder.push('Content-Length: 20\r\n\r\n{"id"');
    expect(messages(decoder.end())).toEqual(["truncated_frame"]);
  });

  it("reports an unfinished header block at end of input", () => {
    const decoder = new FrameDecoder();
    decoder.push("Content-Length: 2");
    expect(messages(decoder.end())).toEqual(["truncated_frame"]);
  });
});

describe("encodeFrame", () => {
  it("encodes NDJSON as a single newline-terminated line", () => {
    expect(encodeFrame({ text: "a\nb" }, "ndjson")).toBe('{"text":"a\\nb"}\n');
  });

  it("encodes Content-Length with the UTF-8 byte length", () => {
    expect(encodeFrame({ t: "✓" }, "content-length")).toBe('Content-Length: 11\r\n\r\n{"t":"✓"}');
  });

  it("round-trips through the decoder", () => {
    const decoder = new FrameDecoder();
    const message = { jsonrpc: "2.0", id: 9, result: { text: "🚀\r\n" } };
    const chunk = encodeFrame(message, "content-length") + encodeFrame(message, "ndjson");
    expect(messages(decoder.push(chunk))).toEqual([message, message]);
  });
});

describe("runStdioTransport", () => {
  it("answers each request using the framing it arrived in", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, echo);
    input.emit('{"id":1}\n');
    input.emit(framed('{"id":2}'));
    input.end();
    await transport.done;
    expect(writes).toEqual([
      encodeFrame({ jsonrpc: "2.0", id: 1, result: { id: 1 } }, "ndjson"),
      encodeFrame({ jsonrpc: "2.0", id: 2, result: { id: 2 } }, "content-length"),
    ]);
  });

  it("writes nothing for notifications", async () => {
    const { input, output, writes } = fakeIo();
    const handler = vi.fn(echo);
    const transport = runStdioTransport(input, output, handler);
    input.emit('{"method":"notifications/initialized"}\n');
    input.end();
    await transport.done;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it("preserves request order even when handlers resolve out of order", async () => {
    const { input, output, writes } = fakeIo();
    const resolvers: Array<() => void> = [];
    const handler: MessageHandler = (message) =>
      new Promise((resolve) => resolvers.push(() => resolve(echo(message))));
    const transport = runStdioTransport(input, output, handler);
    input.emit('{"id":1}\n{"id":2}\n');
    input.end();
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers[0]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]();
    await transport.done;
    expect(writes.map((line) => JSON.parse(line).id)).toEqual([1, 2]);
  });

  it("answers malformed frames with a parse error and keeps serving", async () => {
    const { input, output, writes } = fakeIo();
    const onError = vi.fn();
    const transport = runStdioTransport(input, output, echo, { onError });
    input.emit('{broken\nContent-Length: x\r\n\r\n{"id":3}\n');
    input.end();
    await transport.done;
    expect(writes).toHaveLength(3);
    const [ndjsonError, headerError, ok] = writes;
    expect(ndjsonError.endsWith("\n")).toBe(true);
    expect(JSON.parse(ndjsonError)).toMatchObject({ id: null, error: { code: PARSE_ERROR } });
    expect(headerError.startsWith("Content-Length: ")).toBe(true);
    expect(JSON.parse(headerError.split("\r\n\r\n")[1])).toMatchObject({ id: null, error: { code: PARSE_ERROR } });
    expect(JSON.parse(ok)).toEqual({ jsonrpc: "2.0", id: 3, result: { id: 3 } });
    expect(onError.mock.calls.map(([error]) => (error as FrameError).code)).toEqual(["invalid_json", "invalid_header"]);
  });

  it("turns handler exceptions into internal errors carrying the request id", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, () => {
      throw new Error("boom");
    });
    input.emit('{"id":"a"}\n{"id":"b"}\n');
    input.end();
    await transport.done;
    expect(writes.map((line) => JSON.parse(line))).toEqual([
      { jsonrpc: "2.0", id: "a", error: { code: INTERNAL_ERROR, message: "Internal error: boom" } },
      { jsonrpc: "2.0", id: "b", error: { code: INTERNAL_ERROR, message: "Internal error: boom" } },
    ]);
  });

  it("handles a trailing unterminated line on EOF, then settles and detaches", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, echo);
    input.emit('{"id":4}');
    expect(writes).toEqual([]);
    input.end();
    await transport.done;
    expect(writes.map((line) => JSON.parse(line).id)).toEqual([4]);
    expect(input.listenerCount).toBe(0);
  });

  it("reports a truncated frame on EOF", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, echo);
    input.emit("Content-Length: 50\r\n\r\n{");
    input.end();
    await transport.done;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^Content-Length: \d+\r\n\r\n/);
    expect(writes[0]).toContain(`"code":${PARSE_ERROR}`);
  });

  it("settles immediately on empty input", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, echo);
    input.end();
    await transport.done;
    expect(writes).toEqual([]);
  });

  it("ignores input after close but finishes queued work", async () => {
    const { input, output, writes } = fakeIo();
    const transport = runStdioTransport(input, output, echo);
    input.emit('{"id":1}\n');
    transport.close();
    input.emit('{"id":2}\n');
    await transport.done;
    expect(writes.map((line) => JSON.parse(line).id)).toEqual([1]);
    expect(input.listenerCount).toBe(0);
  });

  it("keeps serving when the output throws", async () => {
    const { input } = fakeIo();
    const write = vi.fn(() => {
      throw new Error("EPIPE");
    });
    const transport = runStdioTransport(input, { write }, echo);
    input.emit('{"id":1}\n{"id":2}\n');
    input.end();
    await transport.done;
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("keeps serving when onError throws", async () => {
    const { input, output, writes } = fakeIo();
    const onError = () => {
      throw new Error("listener failed");
    };
    const transport = runStdioTransport(input, output, echo, { onError });
    input.emit('nope\n{"id":2}\n');
    input.end();
    await transport.done;
    expect(writes.map((line) => JSON.parse(line).id)).toEqual([null, 2]);
  });
});
