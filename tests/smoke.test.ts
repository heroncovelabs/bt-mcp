import { describe, expect, it } from "vitest";
import { qualifyToolName } from "../src/index.js";

describe("bt-mcp smoke", () => {
  it("qualifies tool names deterministically with netuid prefix", () => {
    expect(qualifyToolName(76, "Prepare PR Fix")).toBe("sn76_prepare_pr_fix");
    expect(qualifyToolName(75, "put-artifact")).toBe("sn75_put_artifact");
  });
});
