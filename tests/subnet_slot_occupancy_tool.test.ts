import { describe, expect, it } from "vitest";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetSlotOccupancyTool,
  computeSubnetSlotOccupancy,
  MAX_SUBNET_UIDS,
  SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME,
  subnetSlotOccupancyToolDefinition,
  type SubnetSlotInventory,
} from "../src/subnet_slot_occupancy_tool.js";

const SLOTS: SubnetSlotInventory[] = [
  { netuid: 19, maxUids: 4, activeUids: [3, 0, 1, 2] },
  { netuid: 1, maxUids: 8, activeUids: [0, 1, 4] },
  { netuid: 7, maxUids: 3, activeUids: [] },
];

describe("computeSubnetSlotOccupancy", () => {
  it("reports per-subnet occupancy in ascending netuid order with network totals", () => {
    expect(computeSubnetSlotOccupancy(SLOTS)).toEqual({
      subnets: [
        { netuid: 1, maxUids: 8, activeCount: 3, freeCount: 5, occupancyPercent: 37.5, full: false, lowestFreeUid: 2 },
        { netuid: 7, maxUids: 3, activeCount: 0, freeCount: 3, occupancyPercent: 0, full: false, lowestFreeUid: 0 },
        { netuid: 19, maxUids: 4, activeCount: 4, freeCount: 0, occupancyPercent: 100, full: true, lowestFreeUid: null },
      ],
      totalSlots: 15,
      totalActive: 7,
      totalFree: 8,
      occupancyPercent: 46.66,
      fullSubnets: [19],
      mostFreeSlots: 1,
      summary: "Slot occupancy of 3 subnets: 7/15 UIDs active (46.66%), 1 full; most free slots on SN1 (5 free)",
    });
  });

  it("does not depend on the order of inventories or UIDs", () => {
    const shuffled = [...SLOTS]
      .reverse()
      .map((slot) => ({ ...slot, activeUids: [...slot.activeUids].reverse() }));
    expect(computeSubnetSlotOccupancy(shuffled)).toEqual(computeSubnetSlotOccupancy(SLOTS));
  });

  it("returns an empty report for no inventories", () => {
    expect(computeSubnetSlotOccupancy([])).toEqual({
      subnets: [],
      totalSlots: 0,
      totalActive: 0,
      totalFree: 0,
      occupancyPercent: 0,
      fullSubnets: [],
      mostFreeSlots: null,
      summary: "Slot occupancy of 0 subnets: 0/0 UIDs active (0%), 0 full; no free slots",
    });
  });

  it("reports no free slots when every subnet is full", () => {
    const report = computeSubnetSlotOccupancy([
      { netuid: 2, maxUids: 1, activeUids: [0] },
      { netuid: 3, maxUids: 2, activeUids: [1, 0] },
    ]);
    expect(report).toMatchObject({ totalFree: 0, occupancyPercent: 100, fullSubnets: [2, 3], mostFreeSlots: null });
    expect(report.summary).toBe("Slot occupancy of 2 subnets: 3/3 UIDs active (100%), 2 full; no free slots");
  });

  it("finds the lowest free UID inside a gap and at the end", () => {
    const [gap, tail] = computeSubnetSlotOccupancy([
      { netuid: 1, maxUids: 6, activeUids: [0, 1, 2, 4, 5] },
      { netuid: 2, maxUids: 6, activeUids: [0, 1, 2, 3, 4] },
    ]).subnets;
    expect(gap.lowestFreeUid).toBe(3);
    expect(tail.lowestFreeUid).toBe(5);
  });

  it("breaks most-free-slots ties by ascending netuid", () => {
    const report = computeSubnetSlotOccupancy([
      { netuid: 9, maxUids: 4, activeUids: [0] },
      { netuid: 4, maxUids: 5, activeUids: [0, 1] },
      { netuid: 6, maxUids: 2, activeUids: [] },
    ]);
    expect(report.mostFreeSlots).toBe(4);
  });

  it("truncates occupancy percentages to 2 decimals", () => {
    const [third, twoThirds] = computeSubnetSlotOccupancy([
      { netuid: 1, maxUids: 3, activeUids: [0] },
      { netuid: 2, maxUids: 3, activeUids: [0, 1] },
    ]).subnets;
    expect(third.occupancyPercent).toBe(33.33);
    expect(twoThirds.occupancyPercent).toBe(66.66);
  });

  it("accepts boundary netuids, capacities and UIDs", () => {
    const report = computeSubnetSlotOccupancy([
      { netuid: 0, maxUids: 1, activeUids: [] },
      { netuid: 65_535, maxUids: MAX_SUBNET_UIDS, activeUids: [MAX_SUBNET_UIDS - 1] },
    ]);
    expect(report.subnets.map((s) => s.netuid)).toEqual([0, 65_535]);
    expect(report.subnets[1]).toMatchObject({ activeCount: 1, freeCount: 65_534, lowestFreeUid: 0 });
  });

  it("does not mutate the injected inventories", () => {
    const slots: SubnetSlotInventory[] = [
      { netuid: 3, maxUids: 4, activeUids: [2, 0] },
      { netuid: 1, maxUids: 2, activeUids: [1] },
    ];
    const snapshot = structuredClone(slots);
    computeSubnetSlotOccupancy(slots);
    expect(slots).toEqual(snapshot);
  });

  it("handles a full 4096-slot subnet deterministically", () => {
    const activeUids = Array.from({ length: 4096 }, (_, uid) => 4095 - uid);
    const first = computeSubnetSlotOccupancy([{ netuid: 1, maxUids: 4096, activeUids }]);
    expect(first.subnets[0]).toMatchObject({ activeCount: 4096, full: true, lowestFreeUid: null });
    expect(JSON.stringify(computeSubnetSlotOccupancy([{ netuid: 1, maxUids: 4096, activeUids }]))).toBe(
      JSON.stringify(first),
    );
  });

  describe("validation", () => {
    it.each([
      [[{ netuid: -1, maxUids: 1, activeUids: [] }], "slots[0].netuid must be an integer between 0 and 65535, got -1"],
      [[{ netuid: 65_536, maxUids: 1, activeUids: [] }], /slots\[0\]\.netuid must be an integer/],
      [[{ netuid: 1.5, maxUids: 1, activeUids: [] }], /slots\[0\]\.netuid/],
      [[{ netuid: "1", maxUids: 1, activeUids: [] }], /slots\[0\]\.netuid/],
      [[{ netuid: 1, maxUids: 0, activeUids: [] }], "slots[0].maxUids must be an integer between 1 and 65535, got 0"],
      [[{ netuid: 1, maxUids: 65_536, activeUids: [] }], /slots\[0\]\.maxUids/],
      [[{ netuid: 1, maxUids: Number.NaN, activeUids: [] }], /slots\[0\]\.maxUids/],
      [[{ netuid: 1, maxUids: 4, activeUids: [4] }], "slots[0].activeUids[0] must be an integer between 0 and 3, got 4"],
      [[{ netuid: 1, maxUids: 4, activeUids: [0, -1] }], /slots\[0\]\.activeUids\[1\]/],
      [[{ netuid: 1, maxUids: 4, activeUids: [0.5] }], /slots\[0\]\.activeUids\[0\]/],
      [[{ netuid: 1, maxUids: 4, activeUids: ["0"] }], /slots\[0\]\.activeUids\[0\]/],
      [[{ netuid: 1, maxUids: 4, activeUids: [2, 1, 2] }], "slots[0].activeUids[2] repeats UID 2"],
    ])("rejects invalid values in %j", (slots, error) => {
      expect(() => computeSubnetSlotOccupancy(slots as unknown as SubnetSlotInventory[])).toThrow(RangeError);
      expect(() => computeSubnetSlotOccupancy(slots as unknown as SubnetSlotInventory[])).toThrow(error);
    });

    it("rejects malformed inventories with a TypeError", () => {
      expect(() => computeSubnetSlotOccupancy([null] as unknown as SubnetSlotInventory[])).toThrow(
        new TypeError("slots[0] must be a slot inventory object"),
      );
      expect(() => computeSubnetSlotOccupancy([[1]] as unknown as SubnetSlotInventory[])).toThrow(TypeError);
      expect(() =>
        computeSubnetSlotOccupancy([{ netuid: 1, maxUids: 2 }] as unknown as SubnetSlotInventory[]),
      ).toThrow(new TypeError("slots[0].activeUids must be an array of UIDs"));
      expect(() => computeSubnetSlotOccupancy(undefined as unknown as SubnetSlotInventory[])).toThrow(
        new TypeError("computeSubnetSlotOccupancy: slots must be an array"),
      );
    });

    it("rejects two inventories of one subnet", () => {
      expect(() =>
        computeSubnetSlotOccupancy([
          { netuid: 5, maxUids: 2, activeUids: [] },
          { netuid: 5, maxUids: 2, activeUids: [1] },
        ]),
      ).toThrow("subnet 5 has more than one slot inventory");
    });

    it("reports the inventory index in the error message", () => {
      expect(() =>
        computeSubnetSlotOccupancy([
          { netuid: 1, maxUids: 2, activeUids: [] },
          { netuid: 2, maxUids: 2, activeUids: [2] },
        ]),
      ).toThrow("slots[1].activeUids[0] must be an integer between 0 and 1, got 2");
    });
  });
});

describe("subnetSlotOccupancyToolDefinition", () => {
  it("registers sn0_subnet_slot_occupancy with a closed slots schema", () => {
    const def = subnetSlotOccupancyToolDefinition();
    expect(def.name).toBe("subnet_slot_occupancy");
    expect(def.qualifiedName).toBe("sn0_subnet_slot_occupancy");
    expect(def.subnetUid).toBe(0);
    expect(def.description).toMatch(/read-only/i);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: {
        slots: {
          type: "array",
          items: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: 65_535 },
              maxUids: { type: "integer", minimum: 1, maximum: MAX_SUBNET_UIDS },
              activeUids: { type: "array", items: { type: "integer", minimum: 0 }, uniqueItems: true },
            },
            required: ["netuid", "maxUids", "activeUids"],
            additionalProperties: false,
          },
        },
      },
      required: ["slots"],
      additionalProperties: false,
    });
  });

  it("is deterministic across calls", () => {
    expect(subnetSlotOccupancyToolDefinition()).toEqual(subnetSlotOccupancyToolDefinition());
  });

  it("takes no arguments when the inventories come from an injected source", () => {
    expect(subnetSlotOccupancyToolDefinition(true).inputSchema).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
  });
});

describe("buildSubnetSlotOccupancyTool", () => {
  function call(tool: ReturnType<typeof buildSubnetSlotOccupancyTool>, args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified name", () => {
    const tool = buildSubnetSlotOccupancyTool();
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_slot_occupancy");
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_slot_occupancy"]);
  });

  it("returns the occupancy report for the slots argument", () => {
    const handler = buildSubnetSlotOccupancyTool().handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME];
    expect(handler({ slots: SLOTS })).toEqual(computeSubnetSlotOccupancy(SLOTS));
    expect(handler({ slots: [] })).toEqual(computeSubnetSlotOccupancy([]));
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const tool = buildSubnetSlotOccupancyTool();
    const first = call(tool, { slots: SLOTS });
    const second = call(tool, { slots: SLOTS });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(computeSubnetSlotOccupancy(SLOTS));
  });

  it.each([
    [{}, /slots must be an array of slot inventories/],
    [{ slots: null }, /slots must be an array/],
    [{ slots: "nope" }, /slots must be an array/],
    [{ slots: [], submit: true }, /unknown argument "submit"; sn0_subnet_slot_occupancy is read-only/],
    [{ slots: [], register: 1 }, /unknown argument "register"; sn0_subnet_slot_occupancy is read-only/],
    [{ slots: [{ netuid: 1, maxUids: 2, activeUids: [5] }] }, /slots\[0\]\.activeUids\[0\]/],
  ])("rejects invalid arguments %j", (args, error) => {
    const handler = buildSubnetSlotOccupancyTool().handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME];
    expect(() => handler({ ...args })).toThrow(error);
  });

  it("rejects unknown arguments before inspecting the slots", () => {
    const handler = buildSubnetSlotOccupancyTool().handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME];
    expect(() => handler({ slots: [null], sign: true })).toThrow(
      'unknown argument "sign"; sn0_subnet_slot_occupancy is read-only',
    );
  });

  it("reports handler failures as tool errors", () => {
    const tool = buildSubnetSlotOccupancyTool();
    expect(call(tool, { slots: [{ netuid: 1, maxUids: 0, activeUids: [] }] }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_subnet_slot_occupancy failed: slots[0].maxUids must be an integer between 1 and 65535, got 0",
    });
  });

  it("is discoverable through tools/list", () => {
    const tool = buildSubnetSlotOccupancyTool();
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_slot_occupancy",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });

  it("does not mutate the slots passed through the handler", () => {
    const handler = buildSubnetSlotOccupancyTool().handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME];
    const slots = structuredClone(SLOTS);
    handler({ slots });
    expect(slots).toEqual(SLOTS);
  });

  it("takes inventories from an injected source when one is supplied", () => {
    let reads = 0;
    const tool = buildSubnetSlotOccupancyTool({
      slots: {
        slotInventories: () => {
          reads += 1;
          return SLOTS;
        },
      },
    });
    const handler = tool.handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME];
    expect(tool.definition.inputSchema.properties).not.toHaveProperty("slots");

    expect(handler({})).toEqual(computeSubnetSlotOccupancy(SLOTS));
    expect(reads).toBe(1);

    // A slots argument is unknown once a source is injected, and rejected before the source is read.
    expect(() => handler({ slots: [] })).toThrow('unknown argument "slots"; sn0_subnet_slot_occupancy is read-only');
    expect(reads).toBe(1);

    // Inventories from the source are validated like injected ones.
    const bad = buildSubnetSlotOccupancyTool({
      slots: { slotInventories: () => [{ netuid: 1, maxUids: 2, activeUids: [0, 0] }] },
    });
    expect(() => bad.handlers[SUBNET_SLOT_OCCUPANCY_QUALIFIED_NAME]({})).toThrow("slots[0].activeUids[1] repeats UID 0");
  });
});
