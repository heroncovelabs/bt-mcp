/**
 * Deterministic registry for Bittensor subnet-contract tool manifests.
 *
 * Tool shape and name qualification come from the hub's existing
 * `SubnetToolDefinition` / `qualifyToolName` contract in `./index.js`; this
 * module only adds manifest handling, qualification, and collision detection.
 */

import { qualifyToolName, type SubnetToolDefinition } from "./index.js";

export { qualifyToolName };

/** A tool as published by a subnet contract, before a subnet uid is assigned. */
export type SubnetTool = Omit<SubnetToolDefinition, "subnetUid">;

/** A versioned subnet-contract manifest describing the tools of one subnet. */
export interface SubnetManifest {
  /** Bittensor subnet identifier. Must be a non-negative integer. */
  netuid: number;
  /** Optional semantic version of the subnet contract. */
  version?: string;
  /** Tools exposed by the subnet. */
  tools: SubnetTool[];
}

/** A subnet tool registered under its globally unique qualified name. */
export interface RegisteredTool extends SubnetToolDefinition {
  /** Qualified, globally unique tool name produced by qualifyToolName. */
  qualifiedName: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareByQualifiedName(a: RegisteredTool, b: RegisteredTool): number {
  if (a.qualifiedName < b.qualifiedName) return -1;
  if (a.qualifiedName > b.qualifiedName) return 1;
  return 0;
}

/**
 * Build a sorted, duplicate-free tool registry from subnet manifests.
 *
 * Each tool keeps its raw manifest `name`, is stamped with
 * `subnetUid: manifest.netuid`, and is registered under
 * `qualifiedName = qualifyToolName(manifest.netuid, tool.name)`. The returned
 * array is sorted by code-unit order of `qualifiedName` and never contains the
 * same qualified name twice.
 *
 * Rejects malformed manifests, netuids that are not non-negative integers,
 * tools without a usable `inputSchema`, and qualified-name collisions.
 */
export function buildToolRegistry(manifests: SubnetManifest[]): RegisteredTool[] {
  if (!Array.isArray(manifests)) {
    throw new TypeError("buildToolRegistry: manifests must be an array");
  }

  const registered: RegisteredTool[] = [];
  const seen = new Set<string>();

  manifests.forEach((manifest, manifestIndex) => {
    if (!isObject(manifest)) {
      throw new TypeError(
        `buildToolRegistry: manifest at index ${manifestIndex} must be an object`,
      );
    }

    const { netuid, tools } = manifest;
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0) {
      throw new RangeError(
        `buildToolRegistry: manifest at index ${manifestIndex} has invalid netuid ` +
          `${String(netuid)}; expected a non-negative integer`,
      );
    }
    if (!Array.isArray(tools)) {
      throw new TypeError(
        `buildToolRegistry: manifest at index ${manifestIndex} (netuid ${netuid}) ` +
          "must provide a tools array",
      );
    }

    tools.forEach((tool, toolIndex) => {
      const where = `tool at index ${toolIndex} in manifest at index ${manifestIndex} (netuid ${netuid})`;
      if (!isObject(tool)) {
        throw new TypeError(`buildToolRegistry: ${where} must be an object`);
      }
      if (typeof tool.name !== "string") {
        throw new TypeError(`buildToolRegistry: ${where} must have a string name`);
      }
      if (tool.inputSchema === undefined || tool.inputSchema === null) {
        throw new TypeError(
          `buildToolRegistry: ${where} ("${tool.name}") is missing inputSchema`,
        );
      }
      if (!isObject(tool.inputSchema)) {
        throw new TypeError(
          `buildToolRegistry: ${where} ("${tool.name}") has invalid inputSchema; ` +
            "expected a JSON Schema object",
        );
      }
      if (tool.description !== undefined && typeof tool.description !== "string") {
        throw new TypeError(
          `buildToolRegistry: ${where} ("${tool.name}") has a non-string description`,
        );
      }

      const qualifiedName = qualifyToolName(netuid, tool.name);
      if (seen.has(qualifiedName)) {
        throw new Error(
          `buildToolRegistry: duplicate qualified tool name "${qualifiedName}" ` +
            `(netuid ${netuid})`,
        );
      }
      seen.add(qualifiedName);

      registered.push({
        subnetUid: netuid,
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        qualifiedName,
      });
    });
  });

  return registered.sort(compareByQualifiedName);
}