/**
 * JSON-RPC 2.0 batch dispatch for MCP requests.
 *
 * Wraps a single-request handler so that batch arrays are fanned out entry by
 * entry, notifications (requests without an `id` member) produce no response,
 * and oversized or empty batches are rejected up front. Has no runtime
 * dependencies.
 */

import { INTERNAL_ERROR, INVALID_REQUEST, type JsonRpcResponse } from "./rpc.js";

export type SingleRequestHandler = (
  req: unknown,
) => JsonRpcResponse | Promise<JsonRpcResponse>;

export interface BatchOptions {
  /** Maximum number of entries accepted in one batch array. Defaults to 20. */
  maxBatchSize?: number;
}

export const DEFAULT_MAX_BATCH_SIZE = 20;

function failure(code: number, message: string, id: JsonRpcResponse["id"] = null): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isNotification(req: unknown): boolean {
  return req !== null && typeof req === "object" && !Array.isArray(req) && !("id" in req);
}

function requestId(req: unknown): JsonRpcResponse["id"] {
  if (req === null || typeof req !== "object" || !("id" in req)) return null;
  const { id } = req;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

async function dispatch(
  req: unknown,
  singleHandler: SingleRequestHandler,
): Promise<JsonRpcResponse | null> {
  let response: JsonRpcResponse;
  try {
    response = await singleHandler(req);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    response = failure(INTERNAL_ERROR, `Internal error: ${reason}`, requestId(req));
  }
  return isNotification(req) ? null : response;
}

/**
 * Handle a JSON-RPC 2.0 payload that may be a single request or a batch array.
 *
 * - A single request resolves to its response, or `null` for a notification.
 * - A batch resolves to the responses of its non-notification entries in
 *   input order, or `null` when every entry is a notification.
 * - An empty batch, or one larger than `maxBatchSize`, resolves to a single
 *   -32600 Invalid Request error without invoking the handler.
 * - A throwing handler yields a -32603 error for that entry only.
 */
export async function handleMcpBatch(
  payload: unknown,
  singleHandler: SingleRequestHandler,
  options: BatchOptions = {},
): Promise<JsonRpcResponse[] | JsonRpcResponse | null> {
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new RangeError(`maxBatchSize must be a positive integer, got ${maxBatchSize}`);
  }

  if (!Array.isArray(payload)) {
    return dispatch(payload, singleHandler);
  }
  if (payload.length === 0) {
    return failure(INVALID_REQUEST, "Invalid Request: batch must not be empty");
  }
  if (payload.length > maxBatchSize) {
    return failure(
      INVALID_REQUEST,
      `Invalid Request: batch of ${payload.length} exceeds maximum size ${maxBatchSize}`,
    );
  }

  const results = await Promise.all(payload.map((req) => dispatch(req, singleHandler)));
  const responses = results.filter((response): response is JsonRpcResponse => response !== null);
  return responses.length > 0 ? responses : null;
}
