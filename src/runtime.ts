/**
 * Production wiring for the read-only Bittensor MCP hub.
 *
 * `createBtMcpRuntime` assembles the existing building blocks into one object:
 * parsed configuration, the read-only tool handlers, a per-tool token bucket,
 * a cached chain reader behind a circuit breaker, a per-call guard, metrics,
 * an audit trail and JSON-RPC routing.
 *
 * Every clock read goes through one injected `now` function, so running the
 * same call sequence against a fake clock yields the same results. No timers,
 * network access or third-party dependencies are used.
 */

import { createAuditEntry, type AuditEntry } from "./audit.js";
import { TtlLruCache, type TtlLruCacheOptions, type TtlLruCacheStats } from "./cache.js";
import { RpcCircuitBreaker, type CircuitState, type RpcCircuitBreakerOptions } from "./circuit.js";
import { parseServerConfig, type ServerConfig } from "./config.js";
import { CallGuard } from "./guard.js";
import { McpMetricsCollector, type MetricsSnapshot } from "./metrics.js";
import { TokenBucketLimiter, type TokenBucketLimiterOptions } from "./ratelimit.js";
import { handleMcpRequest } from "./server.js";
import type { JsonRpcResponse, ServerHandlers, ServerTool } from "./server.js";
import {
  buildReadOnlyToolHandlers,
  listToolDefinitions,
  type ChainReader,
} from "./tools.js";

/** Prefix used by the read-only handlers for guard rejections. */
const GUARD_REJECTION_PREFIX = "guard rejected call:";

/** Prefix used by the read-only handlers for extrinsic-style arguments. */
const MUTATING_ARGUMENT_PREFIX = "refusing mutating/extrinsic call:";

/** Stable error codes reported in metrics and audit records. */
const ERROR_CODES = {
  rateLimited: "rate_limited",
  guardDenied: "guard_denied",
  validation: "validation",
  circuitOpen: "circuit_open",
  upstream: "upstream",
} as const;

/** Default bounds for the chain-read cache and the circuit breaker. */
const DEFAULT_CACHE_MAX_ENTRIES = 128;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
const DEFAULT_CIRCUIT_OPEN_DURATION_MS = 30_000;
const DEFAULT_MAX_PAYLOAD_BYTES = 65_536;

/** Thrown when a tool's token bucket is empty. */
export class RateLimitError extends Error {
  /** Milliseconds until the call could succeed; may be `Infinity`. */
  readonly retryAfterMs: number;
  /** Stable error code reported in metrics and audits. */
  readonly code: string = ERROR_CODES.rateLimited;

  constructor(toolName: string, retryAfterMs: number) {
    super(`rate limited: "${toolName}" retry after ${String(retryAfterMs)}ms`);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Thrown when a guarded chain read fails. Carries the underlying `message`
 * unchanged so callers and JSON-RPC output keep the original wording.
 */
export class UpstreamError extends Error {
  /** Stable error code reported in metrics and audits. */
  readonly code: string = ERROR_CODES.upstream;

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "UpstreamError";
  }
}

/** Thrown when a chain read is rejected because the RPC circuit is open. */
export class CircuitOpenError extends Error {
  /** Stable error code reported in metrics and audits. */
  readonly code: string = ERROR_CODES.circuitOpen;

  constructor(operation: string) {
    super(`circuit open: chain read "${operation}" is blocked`);
    this.name = "CircuitOpenError";
  }
}

/** Inputs for {@link createBtMcpRuntime}. */
export interface BtMcpRuntimeOptions {
  /** Read-only chain data source; wrapped so results are cached and circuit-guarded. */
  chain: ChainReader;
  /** Raw configuration accepted by `parseServerConfig`; defaults to `{}`. */
  config?: unknown;
  /** Millisecond clock shared by every component; defaults to `Date.now`. */
  now?: () => number;
  /** Cache overrides; `clock` is always the injected `now`. */
  cache?: Partial<Omit<TtlLruCacheOptions, "clock">>;
  /** Token-bucket overrides; `clock` is always the injected `now`. */
  rateLimit?: Partial<Omit<TokenBucketLimiterOptions, "clock">>;
  /** Circuit-breaker overrides; `clock` is always the injected `now`. */
  circuit?: Partial<Omit<RpcCircuitBreakerOptions, "clock">>;
  /** Guard payload limit in bytes; defaults to 65536. */
  maxPayloadBytes?: number;
  /** Netuids the guard may call; omitted means every netuid is allowed. */
  allowedNetuids?: number[];
  /** Receives every audit record; sink exceptions never affect the call. */
  onAudit?: (entry: AuditEntry) => void;
}

/** Point-in-time view of the runtime components. */
export interface BtMcpRuntimeSnapshot {
  metrics: MetricsSnapshot;
  cache: TtlLruCacheStats;
  circuit: CircuitState;
}

/** Fully wired read-only MCP runtime. */
export interface BtMcpRuntime {
  readonly config: ServerConfig;
  /** Tool definitions as produced by the registry. */
  readonly definitions: ReturnType<typeof listToolDefinitions>;
  /** JSON-RPC handlers; every tool reports `mutatesState: false`. */
  readonly handlers: ServerHandlers;
  readonly guard: CallGuard;
  readonly limiter: TokenBucketLimiter;
  readonly cache: TtlLruCache<unknown>;
  readonly circuit: RpcCircuitBreaker;
  readonly metrics: McpMetricsCollector;
  /** Invoke one tool directly, throwing on any failure. */
  callTool(name: string, args?: Record<string, unknown>): unknown;
  /** Route one JSON-RPC request; never throws. */
  handleRequest(request: unknown): Promise<JsonRpcResponse>;
  /** Detached copy of every audit record produced so far, in emission order. */
  auditEntries(): AuditEntry[];
  snapshot(): BtMcpRuntimeSnapshot;
}

type Args = Record<string, unknown>;

/** Classification used for metrics and audit records. */
type CallOutcome =
  | "ok"
  | "rate_limited"
  | "guard_denied"
  | "validation"
  | "circuit_open"
  | "upstream";

interface CallRecord {
  outcome: CallOutcome;
  errorCode?: string;
}

function isPlainObject(value: unknown): value is Args {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Copy an audit entry so callers cannot mutate the runtime's trail. */
function cloneAuditEntry(entry: AuditEntry): AuditEntry {
  return {
    ...entry,
    args: structuredClone(entry.args),
  };
}

/** Message of an error-like value, without throwing on hostile objects. */
function messageOf(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return String(error);
  } catch {
    return "";
  }
}

/**
 * Classify a thrown tool error. Tagged runtime errors win first, then the
 * handler's mutating-argument and guard rejections (both denied before any
 * chain read), then the `TypeError`/`RangeError` pair used by the handlers for
 * argument validation; anything left is treated as an upstream chain failure.
 */
function classifyThrown(error: unknown): CallRecord {
  if (error instanceof RateLimitError) {
    return { outcome: "rate_limited", errorCode: error.code };
  }
  if (error instanceof CircuitOpenError) {
    return { outcome: "circuit_open", errorCode: error.code };
  }
  if (error instanceof UpstreamError) {
    return { outcome: "upstream", errorCode: error.code };
  }
  const message = messageOf(error);
  if (message.startsWith(MUTATING_ARGUMENT_PREFIX)) {
    return { outcome: "guard_denied", errorCode: ERROR_CODES.guardDenied };
  }
  if (message.startsWith(GUARD_REJECTION_PREFIX)) {
    const reason = message.slice(GUARD_REJECTION_PREFIX.length).toLowerCase();
    return {
      outcome: "guard_denied",
      errorCode: reason.includes("payload") ? ERROR_CODES.validation : ERROR_CODES.guardDenied,
    };
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return { outcome: "validation", errorCode: ERROR_CODES.validation };
  }
  return { outcome: "upstream", errorCode: ERROR_CODES.upstream };
}

/** Cache key: the operation plus its arguments in declaration order. */
function cacheKey(operation: string, args: readonly unknown[]): string {
  return `${operation}(${args.map((arg) => String(arg)).join(",")})`;
}

/** Boxes cache values so a cached `undefined` is distinguishable from a miss. */
interface CacheBox {
  value: unknown;
}

/**
 * Wrap a {@link ChainReader} so every read is cached and every miss passes
 * through the circuit breaker. A hit never touches the breaker or the chain.
 */
function createGuardedChain(
  inner: ChainReader,
  cache: TtlLruCache<unknown>,
  circuit: RpcCircuitBreaker,
): ChainReader {
  function read<T>(operation: string, args: readonly unknown[], fetch: () => T): T {
    const key = cacheKey(operation, args);
    const boxed = cache.get(key) as CacheBox | undefined;
    if (boxed !== undefined) return boxed.value as T;

    if (!circuit.canExecute()) {
      throw new CircuitOpenError(operation);
    }
    let value: T;
    try {
      value = fetch();
    } catch (error) {
      circuit.recordFailure();
      // Tag chain failures as upstream; keep the message for JSON-RPC output.
      throw new UpstreamError(messageOf(error) || `chain read "${operation}" failed`, error);
    }
    circuit.recordSuccess();
    const entry: CacheBox = { value };
    cache.set(key, entry);
    return value;
  }

  return {
    chainStatus: () => read("chainStatus", [], () => inner.chainStatus()),
    subnetTempo: (netuid) => read("subnetTempo", [netuid], () => inner.subnetTempo(netuid)),
    metagraph: (netuid) => read("metagraph", [netuid], () => inner.metagraph(netuid)),
    freeBalanceRao: (address) =>
      read("freeBalanceRao", [address], () => inner.freeBalanceRao(address)),
  };
}

function assertOptions(value: BtMcpRuntimeOptions): void {
  if (value === null || typeof value !== "object") {
    throw new TypeError("createBtMcpRuntime: options must be an object");
  }
  if (value.now !== undefined && typeof value.now !== "function") {
    throw new TypeError("createBtMcpRuntime: now must be a function");
  }
  if (value.onAudit !== undefined && typeof value.onAudit !== "function") {
    throw new TypeError("createBtMcpRuntime: onAudit must be a function");
  }
  if (value.maxPayloadBytes !== undefined && !Number.isInteger(value.maxPayloadBytes)) {
    throw new RangeError("createBtMcpRuntime: maxPayloadBytes must be an integer");
  }
  if (value.allowedNetuids !== undefined && !Array.isArray(value.allowedNetuids)) {
    throw new TypeError("createBtMcpRuntime: allowedNetuids must be an array of netuids");
  }
}

/**
 * Build a fully wired read-only MCP runtime.
 *
 * The configuration is parsed first; every component gets the same injected
 * clock. Each actual tool invocation is rate-limited per tool, timed, counted
 * in metrics, and audited (allow/deny, success/failure). A denied call is
 * audited with `allowed: false`; an admitted call is audited with
 * `allowed: true` even when the chain or circuit later fails.
 */
export function createBtMcpRuntime(options: BtMcpRuntimeOptions): BtMcpRuntime {
  assertOptions(options);
  const {
    chain,
    config: rawConfig = {},
    now = Date.now,
    cache: cacheOptions = {},
    rateLimit: rateLimitOptions = {},
    circuit: circuitOptions = {},
    maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
    allowedNetuids,
    onAudit,
  } = options;

  const config = parseServerConfig(rawConfig);

  const cache = new TtlLruCache<unknown>({
    maxEntries: cacheOptions.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES,
    defaultTtlMs: cacheOptions.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS,
    clock: now,
  });
  const limiter = new TokenBucketLimiter({
    capacity: rateLimitOptions.capacity ?? config.maxCallsPerMinute,
    refillPerSecond: rateLimitOptions.refillPerSecond ?? config.maxCallsPerMinute / 60,
    clock: now,
  });
  const circuit = new RpcCircuitBreaker({
    failureThreshold: circuitOptions.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    openDurationMs: circuitOptions.openDurationMs ?? DEFAULT_CIRCUIT_OPEN_DURATION_MS,
    clock: now,
  });
  const metrics = new McpMetricsCollector();
  const guard = new CallGuard({
    readOnly: config.allowMutations === false,
    maxCallsPerMinute: config.maxCallsPerMinute,
    maxPayloadBytes,
    ...(allowedNetuids === undefined ? {} : { allowedNetuids: [...allowedNetuids] }),
  });

  const guardedChain = createGuardedChain(chain, cache, circuit);
  const rawHandlers = buildReadOnlyToolHandlers({ chain: guardedChain, guard, now });
  const definitions = listToolDefinitions();

  const audits: AuditEntry[] = [];

  function recordAudit(
    toolName: string,
    args: unknown,
    startedAt: number,
    durationMs: number,
    allowed: boolean,
    record: CallRecord,
  ): void {
    try {
      // A raw private key in the arguments makes the record unsafe to store.
      const entry = createAuditEntry({
        timestamp: startedAt,
        toolName,
        args,
        allowed,
        durationMs,
        ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
      });
      audits.push(entry);
      if (onAudit !== undefined) {
        // Fan out a detached copy so the trail and the sink cannot alias.
        onAudit(cloneAuditEntry(entry));
      }
    } catch {
      // Audit failures must not change the tool outcome.
    }
  }

  function recordOutcome(toolName: string, durationMs: number, record: CallRecord): void {
    try {
      metrics.recordCall(toolName, durationMs, record.outcome === "ok", record.errorCode);
    } catch {
      // Metrics problems must not change the tool outcome.
    }
  }

  /** Whether an outcome was rejected before the tool handler ran. */
  function isDenied(outcome: CallOutcome): boolean {
    return outcome === "rate_limited" || outcome === "guard_denied" || outcome === "validation";
  }

  /** Run one instrumented tool invocation; throws on any failure. */
  function invoke(toolName: string, args: Args): unknown {
    const startedAt = now();
    const settle = (record: CallRecord): void => {
      // One clock read per call keeps metrics and audit durations identical.
      const durationMs = Math.max(0, now() - startedAt);
      recordOutcome(toolName, durationMs, record);
      recordAudit(toolName, args, startedAt, durationMs, !isDenied(record.outcome), record);
    };

    const decision = limiter.allow(toolName);
    if (!decision.allowed) {
      const error = new RateLimitError(toolName, decision.retryAfterMs);
      settle({ outcome: "rate_limited", errorCode: error.code });
      throw error;
    }

    let result: unknown;
    try {
      result = rawHandlers[toolName](args);
    } catch (error) {
      settle(classifyThrown(error));
      throw error;
    }
    settle({ outcome: "ok" });
    return result;
  }

  const handlers: ServerHandlers = {};
  for (const definition of definitions) {
    const toolName = definition.qualifiedName;
    const tool: ServerTool = {
      description: definition.description,
      inputSchema: definition.inputSchema,
      mutatesState: false,
      handler: (args) => invoke(toolName, args),
    };
    handlers[toolName] = tool;
  }

  function callTool(name: string, args: Args = {}): unknown {
    if (!hasOwn(handlers, name) || !hasOwn(rawHandlers, name)) {
      throw new Error(`unknown tool: ${String(name)}`);
    }
    if (!isPlainObject(args)) {
      throw new TypeError(`args for "${name}" must be a plain object`);
    }
    return invoke(name, args);
  }

  return {
    config,
    definitions,
    handlers,
    guard,
    limiter,
    cache,
    circuit,
    metrics,
    callTool,
    handleRequest: (request) => handleMcpRequest(request, handlers),
    auditEntries: () => audits.map(cloneAuditEntry),
    snapshot: () => ({
      metrics: metrics.snapshot(),
      cache: cache.stats(),
      circuit: circuit.state(),
    }),
  };
}
