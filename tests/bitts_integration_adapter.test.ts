import { describe, expect, it } from "vitest";
import {
  BittsIntegrationError,
  buildBittsBridgeManifest,
  buildBittsSkillManifest,
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEFAULT_SKILL_NAME,
  generateBittsIntegration,
  MAX_MONITORED_SUBNETS,
} from "../src/bitts_integration_adapter.js";
import { FINNEY_ENDPOINT } from "../src/config.js";

const MONITORING_TOOLS = ["sn0_finney_chain_status", "sn0_subnet_epoch_window", "sn0_subnet_metagraph_summary"];

describe("buildBittsSkillManifest", () => {
  it("builds a read-only skill with defaults for a single subnet", () => {
    const skill = buildBittsSkillManifest({ netuids: [76] });
    expect(skill).toEqual({
      schemaVersion: 1,
      kind: "skill",
      name: DEFAULT_SKILL_NAME,
      description: "Monitor Bittensor subnet 76 through the read-only bt-mcp MCP bridge.",
      bridge: "bt-mcp",
      netuids: [76],
      schedule: { everySeconds: DEFAULT_POLL_INTERVAL_SECONDS },
      permissions: { readOnly: true, signing: false, transfers: false },
      tools: [
        {
          name: "sn0_finney_chain_status",
          description: "Read the current Finney head block, hash, and runtime spec version.",
        },
        {
          name: "sn0_subnet_epoch_window",
          description: "Compute the current epoch window of a subnet from its tempo.",
        },
        {
          name: "sn0_subnet_metagraph_summary",
          description: "Summarise a subnet metagraph: counts, total stake, and top neurons by incentive.",
        },
      ],
      steps: [
        { tool: "sn0_finney_chain_status", arguments: {} },
        { tool: "sn0_subnet_epoch_window", arguments: { netuid: 76 } },
        { tool: "sn0_subnet_metagraph_summary", arguments: { netuid: 76, limit: 10 } },
      ],
    });
  });

  it("sorts and de-duplicates netuids and emits per-subnet steps in order", () => {
    const skill = buildBittsSkillManifest({ netuids: [64, 1, 64, 0], topNeurons: 5 });
    expect(skill.netuids).toEqual([0, 1, 64]);
    expect(skill.description).toBe("Monitor Bittensor subnets 0, 1, 64 through the read-only bt-mcp MCP bridge.");
    expect(skill.steps.map((step) => [step.tool, step.arguments])).toEqual([
      ["sn0_finney_chain_status", {}],
      ["sn0_subnet_epoch_window", { netuid: 0 }],
      ["sn0_subnet_metagraph_summary", { netuid: 0, limit: 5 }],
      ["sn0_subnet_epoch_window", { netuid: 1 }],
      ["sn0_subnet_metagraph_summary", { netuid: 1, limit: 5 }],
      ["sn0_subnet_epoch_window", { netuid: 64 }],
      ["sn0_subnet_metagraph_summary", { netuid: 64, limit: 5 }],
    ]);
  });

  it("honours custom names and schedule", () => {
    const skill = buildBittsSkillManifest({
      netuids: [3],
      skillName: "sn3-watch",
      serverName: "bt_mcp-2",
      pollIntervalSeconds: 12,
    });
    expect(skill.name).toBe("sn3-watch");
    expect(skill.bridge).toBe("bt_mcp-2");
    expect(skill.schedule).toEqual({ everySeconds: 12 });
  });

  it("accepts the netuid and limit bounds", () => {
    const skill = buildBittsSkillManifest({ netuids: [0, 65_535], topNeurons: 256, pollIntervalSeconds: 86_400 });
    expect(skill.netuids).toEqual([0, 65_535]);
    expect(skill.steps.at(-1)).toEqual({
      tool: "sn0_subnet_metagraph_summary",
      arguments: { netuid: 65_535, limit: 256 },
    });
  });

  it("accepts the maximum number of subnets after de-duplication", () => {
    const netuids = Array.from({ length: MAX_MONITORED_SUBNETS }, (_, i) => i);
    expect(buildBittsSkillManifest({ netuids: [...netuids, ...netuids] }).netuids).toEqual(netuids);
  });

  it.each([
    [{ netuids: [] }, /netuids must be a non-empty array/],
    [{ netuids: "1" }, /netuids must be a non-empty array/],
    [{ netuids: [1, -1] }, /netuids\[1\] must be an integer/],
    [{ netuids: [65_536] }, /netuids\[0\] must be an integer/],
    [{ netuids: [1.5] }, /netuids\[0\] must be an integer/],
    [{ netuids: [Number.NaN] }, /netuids\[0\] must be an integer/],
    [{ netuids: ["1"] }, /netuids\[0\] must be an integer/],
    [{ netuids: Array.from({ length: MAX_MONITORED_SUBNETS + 1 }, (_, i) => i) }, /at most 64 subnets/],
    [{ netuids: [1], skillName: "Bad Name" }, /skillName must match/],
    [{ netuids: [1], skillName: "-leading" }, /skillName must match/],
    [{ netuids: [1], skillName: "" }, /skillName must match/],
    [{ netuids: [1], serverName: "bt mcp" }, /serverName must match/],
    [{ netuids: [1], pollIntervalSeconds: 11 }, /pollIntervalSeconds must be an integer in \[12, 86400\]/],
    [{ netuids: [1], pollIntervalSeconds: 86_401 }, /pollIntervalSeconds/],
    [{ netuids: [1], pollIntervalSeconds: 60.5 }, /pollIntervalSeconds/],
    [{ netuids: [1], topNeurons: 0 }, /topNeurons must be an integer in \[1, 256\]/],
    [{ netuids: [1], topNeurons: 257 }, /topNeurons/],
  ])("rejects invalid options %#", (options, message) => {
    expect(() => buildBittsSkillManifest(options as never)).toThrow(BittsIntegrationError);
    expect(() => buildBittsSkillManifest(options as never)).toThrow(message);
  });

  it.each([null, undefined, 42, "netuids", [1]])("rejects non-object options %#", (options) => {
    expect(() => buildBittsSkillManifest(options as never)).toThrow(/options must be an object/);
  });
});

describe("buildBittsBridgeManifest", () => {
  it("pins a read-only stdio bridge with the monitoring tool allowlist", () => {
    expect(buildBittsBridgeManifest({ netuids: [1] })).toEqual({
      schemaVersion: 1,
      kind: "mcp-bridge",
      name: "bt-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "bt-mcp"],
      env: {
        BT_MCP_ENDPOINT: FINNEY_ENDPOINT,
        BT_MCP_READ_ONLY: "true",
        BT_MCP_ALLOW_MUTATIONS: "false",
      },
      readOnly: true,
      allowedTools: MONITORING_TOOLS,
    });
  });

  it("never exposes the wallet balance tool", () => {
    const bridge = buildBittsBridgeManifest({ netuids: [1] });
    expect(bridge.allowedTools.some((tool) => tool.includes("wallet"))).toBe(false);
  });

  it("uses a custom endpoint and server name", () => {
    const bridge = buildBittsBridgeManifest({
      netuids: [1],
      serverName: "subtensor",
      endpoint: "https://lite.example.org:9944",
    });
    expect(bridge.name).toBe("subtensor");
    expect(bridge.env.BT_MCP_ENDPOINT).toBe("https://lite.example.org:9944");
  });

  it.each([
    ["ws://insecure.example.org", /must use https: or wss:/],
    ["not a url", /not a valid URL/],
    ["wss://user:hunter2@node.example.org", /must not embed credentials/],
    ["wss://node.example.org/?token=hunter2", /query string or fragment/],
    ["wss://node.example.org/#frag", /query string or fragment/],
  ])("rejects unsafe endpoint %s", (endpoint, message) => {
    expect(() => buildBittsBridgeManifest({ netuids: [1], endpoint })).toThrow(BittsIntegrationError);
    expect(() => buildBittsBridgeManifest({ netuids: [1], endpoint })).toThrow(message);
  });

  it("returns fresh arrays so callers cannot mutate shared defaults", () => {
    const first = buildBittsBridgeManifest({ netuids: [1] });
    first.args.push("--evil");
    first.allowedTools.push("sn0_wallet_balance_readonly");
    const second = buildBittsBridgeManifest({ netuids: [1] });
    expect(second.args).toEqual(["-y", "bt-mcp"]);
    expect(second.allowedTools).toEqual(MONITORING_TOOLS);
  });
});

describe("generateBittsIntegration", () => {
  it("renders both manifests as pretty JSON with a trailing newline", () => {
    const { skill, bridge } = generateBittsIntegration({ netuids: [76] });
    expect(skill.endsWith("}\n")).toBe(true);
    expect(bridge.endsWith("}\n")).toBe(true);
    expect(JSON.parse(skill)).toEqual(buildBittsSkillManifest({ netuids: [76] }));
    expect(JSON.parse(bridge)).toEqual(buildBittsBridgeManifest({ netuids: [76] }));
    expect(bridge).toContain('\n  "readOnly": true,\n');
  });

  it("is deterministic regardless of netuid order or duplicates", () => {
    const a = generateBittsIntegration({ netuids: [64, 1, 76] });
    const b = generateBittsIntegration({ netuids: [76, 64, 1, 1] });
    expect(a).toEqual(b);
  });

  it("links the skill to the bridge it is rendered with", () => {
    const { skill, bridge } = generateBittsIntegration({ netuids: [5], serverName: "bt-watch" });
    const parsedSkill = JSON.parse(skill);
    const parsedBridge = JSON.parse(bridge);
    expect(parsedSkill.bridge).toBe(parsedBridge.name);
    for (const step of parsedSkill.steps) {
      expect(parsedBridge.allowedTools).toContain(step.tool);
    }
  });

  it("validates every option before rendering", () => {
    expect(() => generateBittsIntegration({ netuids: [1], endpoint: "http://node.example.org" })).toThrow(
      BittsIntegrationError,
    );
    expect(() => generateBittsIntegration({ netuids: [] })).toThrow(BittsIntegrationError);
  });
});
