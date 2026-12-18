/**
 * MCP stdio transport: message framing and a sequential message loop.
 *
 * Two framings are accepted on input, detected per frame:
 * - LSP-style header framing: `Content-Length: N` (plus optional other headers)
 *   terminated by a blank line, followed by exactly N bytes of UTF-8 JSON.
 * - NDJSON: one JSON value per `\n`-terminated line (`\r\n` also accepted).
 *
 * Malformed frames are reported as {@link FrameError}s without losing sync with
 * later frames; end of input flushes a trailing unterminated NDJSON line and
 * reports any truncated header-framed message. Has no runtime dependencies.
 */

export type Framing = "content-length" | "ndjson";

export type FrameErrorCode =
  | "invalid_json"
  | "invalid_header"
  | "missing_content_length"
  | "message_too_large"
  | "truncated_frame";

/** A frame that could not be decoded; `framing` is how the frame was read. */
export class FrameError extends Error {
  constructor(
    readonly code: FrameErrorCode,
    message: string,
    readonly framing: Framing,
  ) {
    super(message);
    this.name = "FrameError";
  }
}

export type DecodedFrame =
  | { kind: "message"; message: unknown; framing: Framing }
  | { kind: "error"; error: FrameError };

export interface FrameDecoderOptions {
  /** Maximum size in bytes of one message body or NDJSON line. Defaults to 4 MiB. */
  maxMessageBytes?: number;
  /** Maximum size in bytes of one header block. Defaults to 8 KiB. */
  maxHeaderBytes?: number;
}

export const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_HEADER_BYTES = 8 * 1024;

export const PARSE_ERROR = -32700;
export const INTERNAL_ERROR = -32603;

const LF = 0x0a;
const CR = 0x0d;
const HEADER_PREFIX = "content-";
const CONTENT_LENGTH_PATTERN = /^\d+$/;

const encoder = new TextEncoder();

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a, 0);
  joined.set(b, a.length);
  return joined;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** Bounds of the blank line ending a header block, or null if incomplete. */
function findHeaderEnd(buffer: Uint8Array): { headerEnd: number; bodyStart: number } | null {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== LF) continue;
    if (buffer[i + 1] === LF) return { headerEnd: i, bodyStart: i + 2 };
    if (buffer[i + 1] === CR && buffer[i + 2] === LF) return { headerEnd: i, bodyStart: i + 3 };
  }
  return null;
}

/**
 * Incremental decoder turning raw stdin chunks into decoded frames.
 *
 * Feed bytes with {@link push}; call {@link end} once at end of input.
 */
export class FrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  /** Body bytes of a rejected header-framed message still to be discarded. */
  private skipBytes = 0;
  /** Whether the rest of an oversized NDJSON line is being discarded. */
  private discardingLine = false;
  private readonly maxMessageBytes: number;
  private readonly maxHeaderBytes: number;

  constructor(options: FrameDecoderOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  }

  push(chunk: string | Uint8Array): DecodedFrame[] {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    this.buffer = concatBytes(this.buffer, bytes);
    const frames: DecodedFrame[] = [];
    while (this.next(frames)) {
      // Keep extracting until the buffer holds no complete frame.
    }
    return frames;
  }

  /** Flush at end of input; a trailing unterminated NDJSON line is still decoded. */
  end(): DecodedFrame[] {
    const frames: DecodedFrame[] = [];
    const rest = this.buffer;
    const pendingSkip = this.skipBytes > 0;
    this.buffer = new Uint8Array(0);
    this.skipBytes = 0;
    if (this.discardingLine) {
      this.discardingLine = false;
      return frames;
    }
    if (pendingSkip) return frames;
    const text = decodeUtf8(rest);
    if (text.trim().length === 0) return frames;
    if (this.looksLikeHeader(rest) === true) {
      frames.push(this.error("truncated_frame", "Unexpected end of input inside a framed message", "content-length"));
    } else {
      frames.push(this.parse(text, "ndjson"));
    }
    return frames;
  }

  /** Extract at most one frame into `frames`; returns false when more input is needed. */
  private next(frames: DecodedFrame[]): boolean {
    if (this.skipBytes > 0) {
      const skipped = Math.min(this.skipBytes, this.buffer.length);
      this.skipBytes -= skipped;
      this.buffer = this.buffer.subarray(skipped);
      if (this.skipBytes > 0) return false;
    }
    if (this.discardingLine) {
      const newline = this.buffer.indexOf(LF);
      if (newline === -1) {
        this.buffer = new Uint8Array(0);
        return false;
      }
      this.discardingLine = false;
      this.buffer = this.buffer.subarray(newline + 1);
    }
    this.skipBlankLines();
    if (this.buffer.length === 0) return false;

    const header = this.looksLikeHeader(this.buffer);
    if (header === undefined) return false;
    return header ? this.nextHeaderFrame(frames) : this.nextLine(frames);
  }

  private skipBlankLines(): void {
    let start = 0;
    while (start < this.buffer.length && (this.buffer[start] === LF || this.buffer[start] === CR)) {
      start++;
    }
    if (start > 0) this.buffer = this.buffer.subarray(start);
  }

  /** True for a header block, false for NDJSON, undefined when still ambiguous. */
  private looksLikeHeader(buffer: Uint8Array): boolean | undefined {
    const prefix = decodeUtf8(buffer.subarray(0, HEADER_PREFIX.length)).toLowerCase();
    if (prefix.length < HEADER_PREFIX.length && HEADER_PREFIX.startsWith(prefix)) {
      return undefined;
    }
    return prefix === HEADER_PREFIX;
  }

  private nextHeaderFrame(frames: DecodedFrame[]): boolean {
    const bounds = findHeaderEnd(this.buffer);
    if (bounds === null) {
      if (this.buffer.length > this.maxHeaderBytes) {
        this.buffer = new Uint8Array(0);
        frames.push(this.error("invalid_header", "Header block exceeds size limit", "content-length"));
      }
      return false;
    }

    const headerText = decodeUtf8(this.buffer.subarray(0, bounds.headerEnd));
    const length = this.contentLength(headerText);
    if (length instanceof FrameError) {
      this.buffer = this.buffer.subarray(bounds.bodyStart);
      frames.push({ kind: "error", error: length });
      return true;
    }
    if (length > this.maxMessageBytes) {
      this.buffer = this.buffer.subarray(bounds.bodyStart);
      this.skipBytes = length;
      frames.push(this.error("message_too_large", `Message of ${length} bytes exceeds size limit`, "content-length"));
      return true;
    }
    if (this.buffer.length - bounds.bodyStart < length) return false;

    const body = this.buffer.subarray(bounds.bodyStart, bounds.bodyStart + length);
    this.buffer = this.buffer.subarray(bounds.bodyStart + length);
    frames.push(this.parse(decodeUtf8(body), "content-length"));
    return true;
  }

  private contentLength(headerText: string): number | FrameError {
    let length: number | undefined;
    for (const rawLine of headerText.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const colon = line.indexOf(":");
      if (colon <= 0) {
        return new FrameError("invalid_header", `Malformed header line: ${JSON.stringify(line)}`, "content-length");
      }
      if (line.slice(0, colon).trim().toLowerCase() !== "content-length") continue;
      const value = line.slice(colon + 1).trim();
      if (!CONTENT_LENGTH_PATTERN.test(value) || (length !== undefined && length !== Number(value))) {
        return new FrameError("invalid_header", `Invalid Content-Length: ${JSON.stringify(value)}`, "content-length");
      }
      length = Number(value);
    }
    if (length === undefined) {
      return new FrameError("missing_content_length", "Header block has no Content-Length", "content-length");
    }
    return length;
  }

  private nextLine(frames: DecodedFrame[]): boolean {
    const newline = this.buffer.indexOf(LF);
    if (newline === -1) {
      if (this.buffer.length > this.maxMessageBytes) {
        this.buffer = new Uint8Array(0);
        this.discardingLine = true;
        frames.push(this.error("message_too_large", "Line exceeds size limit", "ndjson"));
      }
      return false;
    }
    const line = this.buffer.subarray(0, newline);
    this.buffer = this.buffer.subarray(newline + 1);
    if (line.length > this.maxMessageBytes) {
      frames.push(this.error("message_too_large", "Line exceeds size limit", "ndjson"));
      return true;
    }
    const text = decodeUtf8(line);
    if (text.trim().length > 0) frames.push(this.parse(text, "ndjson"));
    return true;
  }

  private parse(text: string, framing: Framing): DecodedFrame {
    try {
      return { kind: "message", message: JSON.parse(text), framing };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.error("invalid_json", `Invalid JSON: ${reason}`, framing);
    }
  }

  private error(code: FrameErrorCode, message: string, framing: Framing): DecodedFrame {
    return { kind: "error", error: new FrameError(code, message, framing) };
  }
}

/** Serialise one message using the given framing. */
export function encodeFrame(message: unknown, framing: Framing): string {
  const json = JSON.stringify(message) ?? "null";
  if (framing === "ndjson") return `${json}\n`;
  return `Content-Length: ${encoder.encode(json).length}\r\n\r\n${json}`;
}

export interface TransportInput {
  on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  off(event: "end", listener: () => void): unknown;
}

export interface TransportOutput {
  write(chunk: string): unknown;
}

/** Handles one decoded message; resolve to `undefined` or `null` to send nothing. */
export type MessageHandler = (message: unknown) => unknown;

export interface StdioTransportOptions extends FrameDecoderOptions {
  /** Called for every malformed frame, after its error response is written. */
  onError?: (error: FrameError) => void;
}

export interface StdioTransport {
  /** Stop reading input; `done` settles once already-queued messages are handled. */
  close(): void;
  /** Resolves after end of input (or `close`) once every queued message is handled. */
  done: Promise<void>;
}

function requestId(message: unknown): string | number | null {
  if (message === null || typeof message !== "object" || !("id" in message)) return null;
  const { id } = message;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/**
 * Run the stdio message loop: decode frames from `input`, pass each message to
 * `handler` strictly in arrival order, and write any response to `output` using
 * the same framing as the request.
 *
 * A malformed frame gets a JSON-RPC -32700 Parse error with a null id; a
 * throwing handler gets a -32603 Internal error carrying the request id.
 */
export function runStdioTransport(
  input: TransportInput,
  output: TransportOutput,
  handler: MessageHandler,
  options: StdioTransportOptions = {},
): StdioTransport {
  const decoder = new FrameDecoder(options);
  let work: Promise<void> = Promise.resolve();
  let stopped = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  function write(message: unknown, framing: Framing): void {
    try {
      output.write(encodeFrame(message, framing));
    } catch {
      // A failing output must not stall the loop for later messages.
    }
  }

  async function processFrame(frame: DecodedFrame): Promise<void> {
    if (frame.kind === "error") {
      const { error } = frame;
      write(
        { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: `Parse error: ${error.message}` } },
        error.framing,
      );
      options.onError?.(error);
      return;
    }
    let response: unknown;
    try {
      response = await handler(frame.message);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      response = {
        jsonrpc: "2.0",
        id: requestId(frame.message),
        error: { code: INTERNAL_ERROR, message: `Internal error: ${reason}` },
      };
    }
    if (response !== undefined && response !== null) write(response, frame.framing);
  }

  function enqueue(frames: DecodedFrame[]): void {
    for (const frame of frames) {
      work = work.then(() => processFrame(frame)).catch(() => {
        // Keep later frames flowing even if an onError callback throws.
      });
    }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    input.off("data", onData);
    input.off("end", onEnd);
    void work.then(resolveDone);
  }

  function onData(chunk: string | Uint8Array): void {
    if (!stopped) enqueue(decoder.push(chunk));
  }

  function onEnd(): void {
    if (stopped) return;
    enqueue(decoder.end());
    stop();
  }

  input.on("data", onData);
  input.on("end", onEnd);
  return { close: stop, done };
}
