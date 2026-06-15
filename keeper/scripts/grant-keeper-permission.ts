/**
 * Generate and sign an ERC-7715 permission payload scoping the Smart Account to
 * call only `harvest()` on the DiemVault.
 *
 * ERC-7715 defines a JSON permission struct that can be submitted to the MetaMask
 * delegation framework. Once registered, the 1Shot relayer can invoke `harvest()`
 * without holding the Smart Account's private key — it presents the signed
 * permission instead.
 *
 * Usage:
 *   pnpm grant-permission > permission.json
 *
 * The output JSON is the signed ERC-7715 struct. Pass this to 1Shot's permission
 * registration endpoint or the MetaMask delegation framework to obtain a
 * permissionId. Store that permissionId in Railway as ONE_SHOT_PERMISSION_ID.
 *
 * NOTE: In production, submit this payload to the MetaMask delegation framework.
 * This script generates the ERC-7715 struct for review and manual submission.
 */

import "dotenv/config";
import {
    encodeFunctionData,
    keccak256,
    parseAbi,
    stringToBytes,
    toHex,
    type Address,
    type Hex,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";

// ─── ERC-7715 types ───────────────────────────────────────────────────────────

interface CallWithValueLtPolicy {
    type: "call-with-value-lt";
    data: {limit: string};
}

interface UsageLimitPolicy {
    type: "usage-limit";
    data: {limit: number};
}

interface TimeLimitPolicy {
    type: "time-limit";
    data: {validAfter: number; validUntil: number};
}

type PermissionPolicy = CallWithValueLtPolicy | UsageLimitPolicy | TimeLimitPolicy;

interface FunctionPermission {
    functionName: string;
    /** 4-byte hex selector */
    selector: Hex;
    policies: PermissionPolicy[];
}

interface ContractCallPermission {
    type: "contract-call";
    data: {
        address: Address;
        abi: string[];
        functions: FunctionPermission[];
    };
}

interface Erc7715Signer {
    type: "account";
    data: {address: Address};
}

interface Erc7715Permission {
    chainId: Hex;
    account: Address;
    signer: Erc7715Signer;
    permissions: ContractCallPermission[];
    expiry: number;
}

interface SignedErc7715Permission extends Erc7715Permission {
    signature: Hex;
    /** keccak256 of the canonical JSON — used as the permissionId by 1Shot. */
    permissionId: Hex;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required env var: ${name}`);
    return v;
}

/**
 * The deployed vault exposes harvest(uint256 amountIn) — see DiemVault.sol and
 * relay-harvest.ts. Its 4-byte selector is keccak256("harvest(uint256)")[0:4].
 *
 * keccak256("harvest(uint256)")[0:4] → 0xddc63262
 */
const HARVEST_SELECTOR: Hex = "0xddc63262";

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const operatorKey = required("OPERATOR_PRIVATE_KEY") as Hex;
    const vaultAddress = required("VAULT_ADDRESS") as Address;

    const account = privateKeyToAccount(operatorKey);
    const smartAccountAddress: Address = account.address; // SA owns the grant; operator signs it

    const now = Math.floor(Date.now() / 1000);
    const ONE_YEAR = 365 * 24 * 60 * 60;
    const expiry = now + ONE_YEAR;

    const harvestAbi = parseAbi([
        "function harvest(uint256 amountIn) external returns (uint256)",
    ]);

    // Verify the selector is correct by encoding a sample call and checking prefix.
    const sampleCalldata = encodeFunctionData({
        abi: harvestAbi,
        functionName: "harvest",
        args: [0n],
    });
    const derivedSelector = sampleCalldata.slice(0, 10) as Hex;
    if (derivedSelector !== HARVEST_SELECTOR) {
        throw new Error(
            `Derived harvest selector ${derivedSelector} does not match expected ${HARVEST_SELECTOR}. `
                + `The vault ABI may have changed — refusing to grant a permission for the wrong selector.`,
        );
    }

    const payload: Erc7715Permission = {
        chainId: toHex(8453), // Base mainnet
        account: smartAccountAddress,
        signer: {
            type: "account",
            data: {address: smartAccountAddress},
        },
        permissions: [
            {
                type: "contract-call",
                data: {
                    address: vaultAddress,
                    abi: [
                        "function harvest(uint256 amountIn) external returns (uint256)",
                    ],
                    functions: [
                        {
                            functionName: "harvest",
                            selector: HARVEST_SELECTOR,
                            policies: [
                                {
                                    // harvest() never needs ETH value — this prevents accidental ETH drain
                                    type: "call-with-value-lt",
                                    data: {limit: "0x0"},
                                },
                                {
                                    // Safety ceiling: max 144 calls per day (one per 10 min).
                                    // Actual Railway cron runs every 30 min — well within limit.
                                    type: "usage-limit",
                                    data: {limit: 144},
                                },
                                {
                                    // Permission valid from now until expiry (365 days).
                                    type: "time-limit",
                                    data: {validAfter: now, validUntil: expiry},
                                },
                            ],
                        },
                    ],
                },
            },
        ],
        expiry,
    };

    // Compute a canonical permissionId — keccak256 of the canonical JSON bytes.
    const canonicalJson = JSON.stringify(payload, null, 0);
    const permissionId: Hex = keccak256(stringToBytes(canonicalJson));

    // Sign the permissionId with the operator key (EIP-191 personal_sign).
    const signature = await account.signMessage({message: permissionId});

    const signed: SignedErc7715Permission = {
        ...payload,
        signature,
        permissionId,
    };

    // Output to stdout — caller redirects to a file or pipes to 1Shot registration endpoint.
    console.log(JSON.stringify(signed, null, 2));

    // Human-readable summary to stderr so it doesn't corrupt the JSON stdout.
    console.error(`\n--- ERC-7715 permission generated ---`);
    console.error(`permissionId : ${permissionId}`);
    console.error(`vault        : ${vaultAddress}`);
    console.error(`account (SA) : ${smartAccountAddress}`);
    console.error(`selector     : ${HARVEST_SELECTOR}  (harvest)`);
    console.error(`expiry       : ${new Date(expiry * 1000).toISOString()}`);
    console.error(`\nNext: store permissionId in Railway as ONE_SHOT_PERMISSION_ID`);

    // NOTE: In production, submit this payload to the MetaMask delegation framework.
    // This script generates the ERC-7715 struct for review and manual submission.
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
