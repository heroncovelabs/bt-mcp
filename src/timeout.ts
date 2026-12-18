/**
 * Bounded deadlines for async read-only tool handlers.
 *
 * {@link withTimeout} races a handler against a timer and always clears the
 * timer once the race settles, so completed calls leave no pending handles.
 */

/** Raised when a tool handler does not settle within its deadline. */
export class ToolTimeoutError extends Error {
  /** The deadline, in milliseconds, that was exceeded. */
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message = `tool handler timed out after ${timeoutMs}ms`) {
    super(message);
    this.name = "ToolTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Run `promiseFactory` and settle with its outcome, or reject with a
 * {@link ToolTimeoutError} if it has not settled within `timeoutMs`.
 *
 * The factory is invoked exactly once; synchronous throws become rejections.
 * Results or errors arriving after the deadline are ignored.
 */
export async function withTimeout<T>(
  promiseFactory: () => Promise<T> | T,
  timeoutMs: number,
): Promise<T> {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeout: timeoutMs must be a finite number > 0, got ${String(timeoutMs)}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeoutError(timeoutMs)), timeoutMs);
  });

  try {
    const task = Promise.resolve().then(promiseFactory);
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
