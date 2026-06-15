import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, encodeAbiParameters, parseAbiParameters } from 'viem';
import { leafHash, buildWeeklyTree, verifyInclusion, type WeeklyRecord } from '../lib/merkle.js';

const A = '0x00000000000000000000000000000000000000aa' as const;
const B = '0x00000000000000000000000000000000000000bb' as const;
const C = '0x00000000000000000000000000000000000000cc' as const;

function rec(depositor: `0x${string}`, micro: bigint, count: number, weekId = 2807): WeeklyRecord {
  return { depositor, weekId, totalConsumedUsdMicro: micro, requestCount: count };
}

test('leafHash matches an independent keccak(abi.encode(...)) reference', () => {
  const r = rec(A, 1_500_000n, 2);
  const ref = keccak256(
    encodeAbiParameters(
      parseAbiParameters('address d, uint256 w, uint256 m, uint256 c'),
      [A, 2807n, 1_500_000n, 2n],
    ),
  );
  assert.equal(leafHash(r), ref);
});

test('leafHash is deterministic', () => {
  const r = rec(A, 1n, 1);
  assert.equal(leafHash(r), leafHash({ ...r }));
});

test('different records → different leaves', () => {
  assert.notEqual(leafHash(rec(A, 1n, 1)), leafHash(rec(A, 2n, 1)));
  assert.notEqual(leafHash(rec(A, 1n, 1)), leafHash(rec(B, 1n, 1)));
});

test('tree builds reproducibly regardless of input order', () => {
  const t1 = buildWeeklyTree([rec(A, 100n, 1), rec(B, 200n, 2), rec(C, 300n, 3)]);
  const t2 = buildWeeklyTree([rec(C, 300n, 3), rec(A, 100n, 1), rec(B, 200n, 2)]);
  assert.equal(t1.root, t2.root);
});

test('inclusion proofs verify for every leaf', () => {
  const records = [rec(A, 100n, 1), rec(B, 200n, 2), rec(C, 300n, 3)];
  const tree = buildWeeklyTree(records);
  for (const r of records) {
    const proof = tree.proofs.get(r.depositor.toLowerCase())!;
    assert.ok(proof, `no proof for ${r.depositor}`);
    assert.equal(verifyInclusion(leafHash(r), proof, tree.root), true);
  }
});

test('tampered leaf fails verification against the root', () => {
  const records = [rec(A, 100n, 1), rec(B, 200n, 2), rec(C, 300n, 3)];
  const tree = buildWeeklyTree(records);
  const proofForA = tree.proofs.get(A.toLowerCase())!;
  const tamperedLeaf = leafHash(rec(A, 999_999n, 99)); // inflated usage
  assert.equal(verifyInclusion(tamperedLeaf, proofForA, tree.root), false);
});

test('wrong proof fails verification', () => {
  const records = [rec(A, 100n, 1), rec(B, 200n, 2)];
  const tree = buildWeeklyTree(records);
  const proofForB = tree.proofs.get(B.toLowerCase())!;
  // Use B's proof to (incorrectly) claim A's leaf.
  assert.equal(verifyInclusion(leafHash(rec(A, 100n, 1)), proofForB, tree.root), false);
});

test('single-leaf tree: root equals the leaf, empty proof verifies', () => {
  const r = rec(A, 100n, 1);
  const tree = buildWeeklyTree([r]);
  assert.equal(tree.root.toLowerCase(), leafHash(r).toLowerCase());
  const proof = tree.proofs.get(A.toLowerCase())!;
  assert.equal(verifyInclusion(leafHash(r), proof, tree.root), true);
});

test('empty tree → zero root', () => {
  const tree = buildWeeklyTree([]);
  assert.equal(tree.root, `0x${'00'.repeat(32)}`);
  assert.equal(tree.leaves.length, 0);
});

test('two-leaf root is sorted-pair keccak of the leaves', () => {
  const ra = rec(A, 100n, 1);
  const rb = rec(B, 200n, 2);
  const tree = buildWeeklyTree([ra, rb]);
  const la = leafHash(ra).toLowerCase();
  const lb = leafHash(rb).toLowerCase();
  const [lo, hi] = la <= lb ? [la, lb] : [lb, la];
  const expected = keccak256(`0x${lo.slice(2)}${hi.slice(2)}` as `0x${string}`);
  assert.equal(tree.root.toLowerCase(), expected.toLowerCase());
});
