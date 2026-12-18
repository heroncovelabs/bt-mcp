/**
 * Offline, deterministic Finney `ChainReader` for trying bt-mcp without a node.
 *
 * Every value is derived from fixed constants and a seeded PRNG, so repeated
 * readers (and repeated calls) return identical chain status, subnet tempos,
 * metagraphs and balances. The reader is read-only by construction: it holds
 * frozen snapshots and exposes no way to sign or submit extrinsics.
 */

import type { ChainReader, ChainStatus, NeuronInfo } from "./tools.js";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const HEX_ALPHABET = "0123456789abcdef";
const RAO_PER_TAO = 1_000_000_000n;
/** Finney's default subnet tempo in blocks. */
const FINNEY_TEMPO = 360;
/** Incentive values are rounded to this many decimal places. */
const INCENTIVE_SCALE = 1_000_000;

/** Head of the demo chain. */
export const DEMO_BLOCK_NUMBER = 6_543_210;
export const DEMO_SPEC_VERSION = 273;

/** Well-known Substrate dev accounts with fixed demo free balances. */
export const DEMO_WALLETS: Readonly<Record<string, { address: string; freeRao: bigint }>> = Object.freeze({
  alice: { address: "5GrwvaEF5zXb26Fz9rcQpDWS5mWBYkfxHmuJyvDwXH9uNpEc", freeRao: 1_250n * RAO_PER_TAO + 500_000_000n },
  bob: { address: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty", freeRao: 42n * RAO_PER_TAO + 123_456_789n },
  charlie: { address: "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y", freeRao: 7_654_321n },
});

interface DemoSubnetSpec {
  netuid: number;
  tempo: number;
  neuronCount: number;
  /** The first `validatorCount` uids hold validator permits and most of the stake. */
  validatorCount: number;
}

/** Subnets available on the demo chain: SN1, SN19, SN64 and SN76. */
const DEMO_SUBNETS: readonly DemoSubnetSpec[] = [
  { netuid: 1, tempo: FINNEY_TEMPO, neuronCount: 256, validatorCount: 64 },
  { netuid: 19, tempo: FINNEY_TEMPO, neuronCount: 256, validatorCount: 64 },
  { netuid: 64, tempo: FINNEY_TEMPO, neuronCount: 256, validatorCount: 64 },
  { netuid: 76, tempo: FINNEY_TEMPO, neuronCount: 128, validatorCount: 32 },
];

/** Netuids served by {@link createDemoChainReader}, ascending. */
export const DEMO_NETUIDS: readonly number[] = Object.freeze(DEMO_SUBNETS.map((s) => s.netuid));

/** Mulberry32: a small, fast, fully deterministic 32-bit PRNG returning [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomString(random: () => number, alphabet: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(random() * alphabet.length)];
  }
  return out;
}

function randomRao(random: () => number, minTao: number, maxTao: number): bigint {
  const tao = BigInt(minTao + Math.floor(random() * (maxTao - minTao)));
  return tao * RAO_PER_TAO + BigInt(Math.floor(random() * Number(RAO_PER_TAO)));
}

function buildMetagraph(spec: DemoSubnetSpec): readonly NeuronInfo[] {
  const random = seededRandom(spec.netuid * 7_919 + 1);
  const rawIncentive: number[] = [];
  const drafts = [];

  for (let uid = 0; uid < spec.neuronCount; uid++) {
    const isValidator = uid < spec.validatorCount;
    // Validators earn dividends rather than incentive; miners share the incentive.
    rawIncentive.push(isValidator ? 0 : random() ** 3);
    drafts.push({
      uid,
      hotkey: "5" + randomString(random, BASE58_ALPHABET, 47),
      stakeRao: isValidator ? randomRao(random, 1_000, 250_000) : randomRao(random, 0, 50),
      validatorPermit: isValidator,
      active: random() >= 0.05,
    });
  }

  const incentiveTotal = rawIncentive.reduce((sum, value) => sum + value, 0);
  return Object.freeze(
    drafts.map((draft, i) =>
      Object.freeze({
        ...draft,
        incentive: incentiveTotal > 0 ? Math.round((rawIncentive[i] / incentiveTotal) * INCENTIVE_SCALE) / INCENTIVE_SCALE : 0,
      }),
    ),
  );
}

/**
 * Create a deterministic, offline Finney `ChainReader`.
 *
 * Unknown subnets report `undefined` tempo and metagraph, matching a live
 * reader; addresses outside {@link DEMO_WALLETS} have a zero free balance.
 */
export function createDemoChainReader(): ChainReader {
  const status: ChainStatus = Object.freeze({
    network: "finney",
    blockNumber: DEMO_BLOCK_NUMBER,
    blockHash: "0x" + randomString(seededRandom(DEMO_BLOCK_NUMBER), HEX_ALPHABET, 64),
    specVersion: DEMO_SPEC_VERSION,
  });
  const tempos = new Map(DEMO_SUBNETS.map((spec) => [spec.netuid, spec.tempo]));
  const metagraphs = new Map(DEMO_SUBNETS.map((spec) => [spec.netuid, buildMetagraph(spec)]));
  const balances = new Map(Object.values(DEMO_WALLETS).map((w) => [w.address, w.freeRao]));

  return {
    chainStatus: () => ({ ...status }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: (netuid) => metagraphs.get(netuid),
    freeBalanceRao: (address) => balances.get(address) ?? 0n,
  };
}
