import {keccak256, encodeAbiParameters} from "viem";

/**
 * Compute the canonical Merkle leaf hash for a depositor's weekly usage record.
 *
 * MUST match `CacheUsageLogger.computeLeaf` exactly:
 *   keccak256(abi.encode(address, uint256, uint256, uint256))
 *
 * Sprint 5's `proxy/src/lib/merkle.ts` calls this when building the weekly
 * tree; Sprint 7's depositor dapp uses it for client-side inclusion-proof
 * verification. The contract's `computeLeaf` view is the on-chain reference;
 * `CacheUsageLogger.t.sol::test_computeLeaf_matchesReference` pins the two
 * implementations together.
 */
export function computeUsageLeaf(args: {
    depositor: `0x${string}`;
    weekId: bigint;
    consumedUsdMicro: bigint;
    requestCount: bigint;
}): `0x${string}` {
    return keccak256(
        encodeAbiParameters(
            [{type: "address"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}],
            [args.depositor, args.weekId, args.consumedUsdMicro, args.requestCount],
        ),
    );
}
