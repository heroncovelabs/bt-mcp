/**
 * Read-only MCP tool `sn0_subnet_slot_occupancy`.
 *
 * Reports how many UID slots of each subnet are taken: active and free slot
 * counts, the occupancy percentage and the lowest free UID. Active UID
 * inventories are injected from outside (`computeSubnetSlotOccupancy(slots)`
 * or an injected {@link SlotInventorySource}), so the report depends only on
 * its input and is fully deterministic plain JSON. No clock, no network and
 * no state are read: the tool only shapes the inventories it is given.
 */

import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_slot_occupancy`. */
export const SUBNET_SLOT_OCCUPANCY_TOOL_NAME = "subnet_slot_occupancy";
export const SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_SLOT_OCCUPANCY_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest UID slot capacity of one subnet (UIDs are u16). */
export const MAX_SUBNET_UIDS = 65_535;

/** Active UID inventory of one subnet: UIDs `0..maxUids - 1`, of which `activeUids` are taken. */
export interface SubnetSlotInventory {
  netuid: number;
  /** Slot capacity of the subnet, between 1 and {@link MAX_SUBNET_UIDS}. */
  maxUids: number;
  /** Distinct active UIDs, each in `[0, maxUids)`, in any order. */
  activeUids: readonly number[];
}

/**
 * Optional read-only source of slot inventories. Passed to
 * {@link buildSubnetSlotOccupancyTool}, it replaces the `slots` tool argument,
 * so a host can wire the tool straight to its own metagraph store.
 */
export interface SlotInventorySource {
  /** Inventories in any order; each is validated like an injected inventory. */
  slotInventories(): readonly SubnetSlotInventory[];
}

/** Dependencies of {@link buildSubnetSlotOccupancyTool}. Omit it to take inventories from the tool call. */
export interface SubnetSlotOccupancyToolDeps {
  slots?: SlotInventorySource;
}

/** Slot occupancy of one subnet. */
export interface SubnetSlotOccupancy {
  netuid: number;
  maxUids: number;
  activeCount: number;
  freeCount: number;
  /** `activeCount / maxUids` as a percentage, truncated to 2 decimals. */
  occupancyPercent: number;
  /** Every slot is taken (`freeCount === 0`). */
  full: boolean;
  /** Smallest UID not in the active inventory, or `null` when the subnet is full. */
  lowestFreeUid: number | null;
}

export interface SubnetSlotOccupancyReport {
  /** Subnets in ascending netuid order. */
  subnets: SubnetSlotOccupancy[];
  totalSlots: number;
  totalActive: number;
  totalFree: number;
  /** `totalActive / totalSlots` as a percentage, truncated to 2 decimals; `0` when there are no slots. */
  occupancyPercent: number;
  /** Netuids of the full subnets, ascending. */
  fullSubnets: number[];
  /** Netuid with the most free slots (ties by ascending netuid), or `null` when no subnet has a free slot. */
  mostFreeSlots: number | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

/** `numerator / denominator` as a percentage truncated to 2 decimals; `denominator` is positive. */
function percentTruncated(numerator: number, denominator: number): number {
  return Math.floor((numerator * 10_000) / denominator) / 100;
}

function readNetuid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_NETUID}, got ${String(value)}`);
  }
  return value;
}

function readMaxUids(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_SUBNET_UIDS) {
    throw new RangeError(`${field} must be an integer between 1 and ${MAX_SUBNET_UIDS}, got ${String(value)}`);
  }
  return value;
}

/** Validated set of the active UIDs; the caller's array is only read. */
function readActiveUids(value: unknown, maxUids: number, field: string): Set<number> {
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of UIDs`);
  }
  const uids = new Set<number>();
  value.forEach((uid: unknown, index) => {
    if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid >= maxUids) {
      throw new RangeError(`${field}[${index}] must be an integer between 0 and ${maxUids - 1}, got ${String(uid)}`);
    }
    if (uids.has(uid)) {
      throw new RangeError(`${field}[${index}] repeats UID ${uid}`);
    }
    uids.add(uid);
  });
  return uids;
}

function occupancyOf(inventory: unknown, index: number): SubnetSlotOccupancy {
  if (inventory === null || typeof inventory !== "object" || Array.isArray(inventory)) {
    throw new TypeError(`slots[${index}] must be a slot inventory object`);
  }
  const record = inventory as Record<string, unknown>;
  const netuid = readNetuid(record.netuid, `slots[${index}].netuid`);
  const maxUids = readMaxUids(record.maxUids, `slots[${index}].maxUids`);
  const active = readActiveUids(record.activeUids, maxUids, `slots[${index}].activeUids`);

  let lowestFreeUid: number | null = null;
  for (let uid = 0; uid < maxUids; uid++) {
    if (!active.has(uid)) {
      lowestFreeUid = uid;
      break;
    }
  }
  const freeCount = maxUids - active.size;
  return {
    netuid,
    maxUids,
    activeCount: active.size,
    freeCount,
    occupancyPercent: percentTruncated(active.size, maxUids),
    full: freeCount === 0,
    lowestFreeUid,
  };
}

function summarize(report: Omit<SubnetSlotOccupancyReport, "summary">): string {
  const prefix =
    `Slot occupancy of ${report.subnets.length} subnets: ` +
    `${report.totalActive}/${report.totalSlots} UIDs active (${report.occupancyPercent}%), ` +
    `${report.fullSubnets.length} full`;
  if (report.mostFreeSlots === null) {
    return `${prefix}; no free slots`;
  }
  const roomiest = report.subnets.find((subnet) => subnet.netuid === report.mostFreeSlots);
  return `${prefix}; most free slots on SN${report.mostFreeSlots} (${roomiest?.freeCount ?? 0} free)`;
}

/**
 * Compute the slot occupancy of every subnet in `slots`. Pure and
 * deterministic: `slots` is read once and never mutated, the order of
 * inventories and of their UIDs does not matter, and subnets are reported in
 * ascending netuid order.
 *
 * @throws TypeError when `slots`, an inventory or its `activeUids` has the
 *   wrong shape, and RangeError for invalid netuids, capacities or UIDs, a
 *   repeated UID, or two inventories of one subnet.
 */
export function computeSubnetSlotOccupancy(slots: readonly SubnetSlotInventory[]): SubnetSlotOccupancyReport {
  if (!Array.isArray(slots)) {
    throw new TypeError("computeSubnetSlotOccupancy: slots must be an array");
  }

  const byNetuid = new Map<number, SubnetSlotOccupancy>();
  slots.forEach((inventory, index) => {
    const occupancy = occupancyOf(inventory, index);
    if (byNetuid.has(occupancy.netuid)) {
      throw new RangeError(`subnet ${occupancy.netuid} has more than one slot inventory`);
    }
    byNetuid.set(occupancy.netuid, occupancy);
  });
  const subnets = [...byNetuid.values()].sort((a, b) => a.netuid - b.netuid);

  let totalSlots = 0;
  let totalActive = 0;
  let mostFree: SubnetSlotOccupancy | null = null;
  for (const subnet of subnets) {
    totalSlots += subnet.maxUids;
    totalActive += subnet.activeCount;
    // Subnets are in ascending netuid order, so a tie keeps the earlier netuid.
    if (subnet.freeCount > 0 && (mostFree === null || subnet.freeCount > mostFree.freeCount)) {
      mostFree = subnet;
    }
  }

  const report = {
    subnets,
    totalSlots,
    totalActive,
    totalFree: totalSlots - totalActive,
    occupancyPercent: totalSlots === 0 ? 0 : percentTruncated(totalActive, totalSlots),
    fullSubnets: subnets.filter((subnet) => subnet.full).map((subnet) => subnet.netuid),
    mostFreeSlots: mostFree?.netuid ?? null,
  };
  return { ...report, summary: summarize(report) };
}

/**
 * Registry entry for the tool, qualified under the hub netuid.
 *
 * `slotsFromSource` (set by {@link buildSubnetSlotOccupancyTool} when a
 * {@link SlotInventorySource} is injected) drops the `slots` argument from the
 * schema, so the published schema matches what the handler accepts.
 */
export function subnetSlotOccupancyToolDefinition(slotsFromSource = false): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_SLOT_OCCUPANCY_TOOL_NAME,
          description:
            "Read-only subnet slot occupancy from injected active UID inventories: active and free " +
            "UID slots, occupancy percentage and lowest free UID per subnet, plus network totals. " +
            "Accepts `{ slots: [{ netuid, maxUids, activeUids }] }` as arguments; a host may supply " +
            "the inventories from an injected source instead.",
          inputSchema: {
            type: "object",
            properties: slotsFromSource
              ? {}
              : {
                  slots: {
                    type: "array",
                    description: "One active UID inventory per subnet; netuids are unique",
                    items: {
                      type: "object",
                      properties: {
                        netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
                        maxUids: {
                          type: "integer",
                          minimum: 1,
                          maximum: MAX_SUBNET_UIDS,
                          description: "UID slot capacity of the subnet",
                        },
                        activeUids: {
                          type: "array",
                          items: { type: "integer", minimum: 0 },
                          uniqueItems: true,
                          description: "Active UIDs, each below maxUids",
                        },
                      },
                      required: ["netuid", "maxUids", "activeUids"],
                      additionalProperties: false,
                    },
                  },
                },
            required: slotsFromSource ? [] : ["slots"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_subnet_slot_occupancy` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only and returns its report synchronously:
 * - without `deps.slots`, it accepts only the `slots` argument and passes it
 *   to {@link computeSubnetSlotOccupancy};
 * - with `deps.slots`, the inventories come from the injected source and the
 *   call accepts no arguments.
 *
 * Every other argument, including `submit`, is rejected before any work is
 * done. It reads no clock, chain or state and mutates nothing. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetSlotOccupancyTool(deps: SubnetSlotOccupancyToolDeps = {}): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const source = deps.slots;
  const allowedArgs: ReadonlySet<string> = new Set(source === undefined ? ["slots"] : []);

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!allowedArgs.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME} is read-only`);
      }
    }
    if (source !== undefined) {
      return computeSubnetSlotOccupancy(source.slotInventories());
    }
    if (!Array.isArray(args.slots)) {
      throw new TypeError("slots must be an array of slot inventories");
    }
    return computeSubnetSlotOccupancy(args.slots as readonly SubnetSlotInventory[]);
  };

  return {
    definition: subnetSlotOccupancyToolDefinition(source !== undefined),
    handlers: { [SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME]: handler },
  };
}
