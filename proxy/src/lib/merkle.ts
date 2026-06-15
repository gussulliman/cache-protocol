/**
 * Weekly attestation Merkle tree.
 *
 * Each leaf commits to one depositor's total usage for the week:
 *
 *   leaf = keccak256(abi.encode(depositor, week_id, total_consumed_usd_micro, request_count))
 *
 * The tree uses OpenZeppelin-style sorted-pair hashing (sortPairs) so inclusion
 * proofs are position-independent and verifiable by an on-chain
 * `MerkleProof.verify`. The root is published on-chain (Sprint 6:
 * CacheUsageLogger); the full leaf set is pinned to IPFS so anyone can
 * re-derive and audit it.
 */

import { MerkleTree } from 'merkletreejs';
import { keccak256, encodeAbiParameters, parseAbiParameters } from 'viem';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface WeeklyRecord {
  depositor: `0x${string}`;
  weekId: number;
  totalConsumedUsdMicro: bigint;
  requestCount: number;
}

/** A sorted-pair inclusion proof: the ordered list of sibling hashes. */
export type Proof = `0x${string}`[];

export interface WeeklyTree {
  root: `0x${string}`;
  proofs: Map<string, Proof>;
  leaves: `0x${string}`[];
}

/** keccak256(abi.encode(address, uint256, uint256, uint256)) — one leaf. */
export function leafHash(record: WeeklyRecord): `0x${string}` {
  const encoded = encodeAbiParameters(
    parseAbiParameters('address depositor, uint256 weekId, uint256 totalConsumedUsdMicro, uint256 requestCount'),
    [
      record.depositor,
      BigInt(record.weekId),
      record.totalConsumedUsdMicro,
      BigInt(record.requestCount),
    ],
  );
  return keccak256(encoded);
}

function hexToBuf(hex: string): Buffer {
  return Buffer.from(hex.replace(/^0x/, ''), 'hex');
}

// merkletreejs hashes internal nodes with this fn; leaves are pre-hashed.
function keccakBuf(data: Buffer): Buffer {
  return hexToBuf(keccak256(`0x${data.toString('hex')}` as `0x${string}`));
}

/**
 * Build the weekly tree. Records are sorted by depositor for determinism so
 * the same input always yields the same root regardless of insertion order.
 */
export function buildWeeklyTree(records: WeeklyRecord[]): WeeklyTree {
  const sorted = [...records].sort((a, b) =>
    a.depositor.toLowerCase() < b.depositor.toLowerCase() ? -1 : a.depositor.toLowerCase() > b.depositor.toLowerCase() ? 1 : 0,
  );
  const leafHexes = sorted.map(leafHash);
  const leafBufs = leafHexes.map(hexToBuf);

  const tree = new MerkleTree(leafBufs, keccakBuf, { sortPairs: true });
  const rootHex = tree.getHexRoot() as `0x${string}`;
  // Empty tree → merkletreejs returns '0x'. Normalise to the zero root.
  const root = (rootHex === '0x' ? `0x${'00'.repeat(32)}` : rootHex) as `0x${string}`;

  const proofs = new Map<string, Proof>();
  sorted.forEach((rec, i) => {
    const proof = tree.getHexProof(leafBufs[i]) as Proof;
    proofs.set(rec.depositor.toLowerCase(), proof);
  });

  return { root, proofs, leaves: leafHexes };
}

/**
 * Verify a sorted-pair inclusion proof — mirrors OZ `MerkleProof.verify`, so
 * a proof that passes here also passes on-chain.
 */
export function verifyInclusion(leaf: `0x${string}`, proof: Proof, root: `0x${string}`): boolean {
  let computed = leaf.toLowerCase() as `0x${string}`;
  for (const sibling of proof) {
    const sib = sibling.toLowerCase() as `0x${string}`;
    const [a, b] = computed <= sib ? [computed, sib] : [sib, computed];
    computed = keccak256(`0x${a.slice(2)}${b.slice(2)}` as `0x${string}`).toLowerCase() as `0x${string}`;
  }
  return computed === root.toLowerCase();
}

/**
 * Publish the week's leaf set so the root is auditable off-chain.
 *
 * ⚠️ INFERRED / PLACEHOLDER IPFS API — this v0 implementation writes a JSON
 * file to proxy/out/weekly-<weekId>.json and returns a synthetic `ipfs://`
 * pointer derived from the content hash. PRODUCTION MUST replace this with a
 * real pinning service (web3.storage / Pinata) and return the genuine CID.
 * Do NOT treat the returned pointer as a resolvable CID in v0.
 */
export async function publishToIpfs(
  records: WeeklyRecord[],
  weekId: number,
  outDir = join(process.cwd(), 'out'),
): Promise<string> {
  const { root } = buildWeeklyTree(records);
  const payload = {
    weekId,
    root,
    generatedAtNote: 'timestamp omitted by caller — stamp at publish site',
    records: records.map((r) => ({
      depositor: r.depositor,
      weekId: r.weekId,
      totalConsumedUsdMicro: r.totalConsumedUsdMicro.toString(),
      requestCount: r.requestCount,
    })),
  };
  const json = JSON.stringify(payload, null, 2);
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `weekly-${weekId}.json`);
  writeFileSync(file, json, 'utf8');

  // ⚠️ INFERRED: a real CID is base32 of a multihash over the DAG-PB/UnixFS
  // node, NOT a keccak of the bytes. This is a deterministic stand-in only.
  const pseudoCid = keccak256(`0x${Buffer.from(json, 'utf8').toString('hex')}` as `0x${string}`).slice(2);
  return `ipfs://placeholder-${pseudoCid}`;
}
