/**
 * High-level read-only MCP tool `sn0_subnet_emission_forecast`.
 *
 * Projects the TAO and alpha emission a subnet accrues over the next 7 and
 * 30 days from an injected snapshot of its tempo, alpha price and share of the
 * network block emission. Emission is distributed once per completed epoch of
 * `tempo` blocks, so only whole epochs within each horizon accrue. All
 * amounts are `bigint` rao (1 alpha = 10^9 alpha rao) emitted as decimal
 * strings, so outputs are exact, deterministic plain JSON values. The tool
 * never signs or submits extrinsics.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { RAO_PER_TAO } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_emission_forecast`. */
export const EMISSION_FORECAST_TOOL_NAME = "subnet_emission_forecast";
export const EMISSION_FORECAST_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, EMISSION_FORECAST_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Blocks per day at Finney's 12 second block time. */
export const BLOCKS_PER_DAY = 7_200;
/** Forecast horizons, in days. */
export const FORECAST_HORIZON_DAYS: readonly number[] = [7, 30];
/** Network-wide TAO emitted per block when the snapshot does not specify one. */
export const DEFAULT_BLOCK_EMISSION_RAO = RAO_PER_TAO;

/** Emission shares are applied in parts per billion. */
const PPB = 1_000_000_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Point-in-time emission inputs of one subnet. */
export interface EmissionSnapshot {
  /** Blocks per epoch; emission is distributed once per completed epoch. */
  tempo: number;
  /** TAO rao paid per whole alpha (10^9 alpha rao). */
  alphaPriceRao: bigint;
  /** Fraction of the network block emission routed to the subnet, in [0, 1]. */
  emissionShare: number;
  /** Network-wide TAO rao emitted per block; defaults to `DEFAULT_BLOCK_EMISSION_RAO`. */
  blockEmissionRao?: bigint;
}

/** Read-only view of subnet emission snapshots; implementations must not submit extrinsics. */
export interface EmissionSnapshotReader {
  /** Snapshot of subnet `netuid`, or `undefined` when none is available. */
  emissionSnapshot(netuid: number): EmissionSnapshot | undefined;
}

export interface EmissionForecastDeps {
  snapshots: EmissionSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Emission accrued over one forecast horizon. */
export interface EmissionHorizon {
  days: number;
  blocks: number;
  /** Whole epochs completed within the horizon. */
  epochs: number;
  /** Rao amounts as decimal strings. */
  taoRao: string;
  tao: string;
  /** Accrued TAO converted at the snapshot alpha price, rounded down; `null` when the price is zero. */
  alphaRao: string | null;
  alpha: string | null;
}

export interface SubnetEmissionForecast {
  netuid: number;
  tempo: number;
  alphaPriceTao: string;
  /** Emission share in parts per billion, as applied to the block emission. */
  emissionSharePpb: number;
  blockEmissionTao: string;
  /** TAO accrued per completed epoch. */
  taoPerEpoch: string;
  /** One entry per horizon of `FORECAST_HORIZON_DAYS`, in order. */
  horizons: EmissionHorizon[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function validateSnapshot(snapshot: EmissionSnapshot): bigint {
  const { tempo, alphaPriceRao, emissionShare, blockEmissionRao } = snapshot;
  if (!Number.isSafeInteger(tempo) || tempo <= 0) {
    throw new RangeError(`tempo must be a positive integer, got ${tempo}`);
  }
  if (typeof alphaPriceRao !== "bigint" || alphaPriceRao < 0n) {
    throw new RangeError("alphaPriceRao must be a non-negative bigint rao amount");
  }
  if (typeof emissionShare !== "number" || !(emissionShare >= 0 && emissionShare <= 1)) {
    throw new RangeError(`emissionShare must be a number between 0 and 1, got ${emissionShare}`);
  }
  if (blockEmissionRao !== undefined && (typeof blockEmissionRao !== "bigint" || blockEmissionRao < 0n)) {
    throw new RangeError("blockEmissionRao must be a non-negative bigint rao amount");
  }
  return BigInt(Math.round(emissionShare * Number(PPB)));
}

/**
 * Project the emission subnet `netuid` accrues over each forecast horizon.
 *
 * Per-epoch TAO is `tempo * blockEmission * share`, rounded down to whole rao;
 * each horizon accrues that amount once per whole epoch it contains. Alpha is
 * the accrued TAO divided by the alpha price, rounded down to whole alpha rao.
 *
 * @throws RangeError for a non-positive tempo, negative amounts, or an
 *   emission share outside [0, 1].
 */
export function forecastSubnetEmission(netuid: number, snapshot: EmissionSnapshot): SubnetEmissionForecast {
  const sharePpb = validateSnapshot(snapshot);
  const { tempo, alphaPriceRao } = snapshot;
  const blockEmissionRao = snapshot.blockEmissionRao ?? DEFAULT_BLOCK_EMISSION_RAO;
  const taoPerEpochRao = (BigInt(tempo) * blockEmissionRao * sharePpb) / PPB;

  const horizons = FORECAST_HORIZON_DAYS.map((days): EmissionHorizon => {
    const blocks = days * BLOCKS_PER_DAY;
    const epochs = Math.floor(blocks / tempo);
    const taoRao = taoPerEpochRao * BigInt(epochs);
    const alphaRao = alphaPriceRao === 0n ? null : (taoRao * RAO_PER_TAO) / alphaPriceRao;
    return {
      days,
      blocks,
      epochs,
      taoRao: taoRao.toString(),
      tao: formatRaoToTao(taoRao),
      alphaRao: alphaRao === null ? null : alphaRao.toString(),
      alpha: alphaRao === null ? null : formatRaoToTao(alphaRao),
    };
  });

  const alphaPriceTao = formatRaoToTao(alphaPriceRao);
  const projections = horizons
    .map((h) => `${h.days}d ${h.tao} TAO` + (h.alpha === null ? "" : ` (~${h.alpha} alpha)`))
    .join(", ");
  return {
    netuid,
    tempo,
    alphaPriceTao,
    emissionSharePpb: Number(sharePpb),
    blockEmissionTao: formatRaoToTao(blockEmissionRao),
    taoPerEpoch: formatRaoToTao(taoPerEpochRao),
    horizons,
    summary: `SN${netuid} emission forecast at tempo ${tempo} and alpha price ${alphaPriceTao} TAO: ${projections}`,
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function emissionForecastToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: EMISSION_FORECAST_TOOL_NAME,
          description:
            "Read-only 7-day and 30-day projection of a subnet's TAO and alpha emission accruals " +
            "from its tempo, alpha price and emission share.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
            },
            required: ["netuid"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_subnet_emission_forecast` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid`, then asks the
 * guard to approve a non-mutating call before reading the snapshot. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildEmissionForecastTool(deps: EmissionForecastDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { snapshots, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${EMISSION_FORECAST_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: EMISSION_FORECAST_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const snapshot = snapshots.emissionSnapshot(netuid);
    if (snapshot === undefined) {
      throw new Error(`no emission snapshot for subnet ${netuid}`);
    }
    return forecastSubnetEmission(netuid, snapshot);
  };

  return {
    definition: emissionForecastToolDefinition(),
    handlers: { [EMISSION_FORECAST_QUALIFIED_NAME]: handler },
  };
}
