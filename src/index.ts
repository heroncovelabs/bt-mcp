export interface SubnetToolDefinition {
  subnetUid: number;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function qualifyToolName(subnetUid: number, rawName: string): string {
  const clean = rawName.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `sn${subnetUid}_${clean || "tool"}`;
}
