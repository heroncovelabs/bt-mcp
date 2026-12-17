/**
 * Read-only safety enforcement and per-call rate/budget guards for tool calls.
 *
 * All time handling is driven by `ToolCallRequest.timestampMs`, so decisions are
 * fully deterministic and never depend on the wall clock.
 */

/** Length of the sliding rate-limit window in milliseconds. */
const WINDOW_MS = 60_000;

/** Static policy applied to every tool call. */
export interface GuardPolicy {
  /** When true, calls that mutate state are rejected. */
  readOnly: boolean;
  /** Maximum allowed calls within any sliding 60-second window. */
  maxCallsPerMinute: number;
  /** Maximum allowed request payload size in bytes (inclusive). */
  maxPayloadBytes: number;
  /** Netuids that may be called. Omit to allow every netuid; `[]` allows none. */
  allowedNetuids?: number[];
}

/** A single tool call to be checked against the policy. */
export interface ToolCallRequest {
  toolName: string;
  netuid: number;
  mutatesState?: boolean;
  payloadBytes: number;
  timestampMs: number;
}

/** Outcome of checking a tool call. */
export interface GuardDecision {
  allowed: boolean;
  /** Why the call was rejected; absent when allowed. */
  reason?: string;
  /** Calls still available in the current window after this decision. */
  remainingCalls?: number;
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `CallGuard: ${name} must be a non-negative integer, got ${String(value)}`,
    );
  }
}

/**
 * Stateful guard enforcing a `GuardPolicy`.
 *
 * Rules are checked in order: read-only, netuid allow-list, payload size, then
 * the sliding-window rate limit. Only allowed calls count toward the rate limit.
 * A call at time `t` occupies the window until `t + 60_000` (exclusive).
 */
export class CallGuard {
  private readonly policy: GuardPolicy;
  private readonly allowedNetuids: ReadonlySet<number> | undefined;
  private callTimestamps: number[] = [];

  constructor(policy: GuardPolicy) {
    assertNonNegativeInteger("maxCallsPerMinute", policy.maxCallsPerMinute);
    assertNonNegativeInteger("maxPayloadBytes", policy.maxPayloadBytes);
    this.policy = { ...policy };
    this.allowedNetuids =
      policy.allowedNetuids === undefined ? undefined : new Set(policy.allowedNetuids);
  }

  check(req: ToolCallRequest): GuardDecision {
    if (this.policy.readOnly && req.mutatesState === true) {
      return {
        allowed: false,
        reason: `tool "${req.toolName}" mutates state but the guard is read-only`,
      };
    }
    if (this.allowedNetuids !== undefined && !this.allowedNetuids.has(req.netuid)) {
      return {
        allowed: false,
        reason: `netuid ${req.netuid} is not in the allowed netuids`,
      };
    }
    if (req.payloadBytes > this.policy.maxPayloadBytes) {
      return {
        allowed: false,
        reason:
          `payload of ${req.payloadBytes} bytes exceeds the limit of ` +
          `${this.policy.maxPayloadBytes} bytes`,
      };
    }

    const windowStart = req.timestampMs - WINDOW_MS;
    this.callTimestamps = this.callTimestamps.filter((t) => t > windowStart);

    const used = this.callTimestamps.length;
    if (used >= this.policy.maxCallsPerMinute) {
      return {
        allowed: false,
        reason: `rate limit of ${this.policy.maxCallsPerMinute} calls per minute exceeded`,
        remainingCalls: 0,
      };
    }

    this.callTimestamps.push(req.timestampMs);
    return {
      allowed: true,
      remainingCalls: this.policy.maxCallsPerMinute - used - 1,
    };
  }

  /** Forget all recorded calls, restoring the full rate-limit budget. */
  reset(): void {
    this.callTimestamps = [];
  }
}
