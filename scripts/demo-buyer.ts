/**
 * scripts/demo-buyer.ts — END-TO-END DEMO FOR HACKATHON VIDEO
 *
 * Simulates an AntSeed buyer initiating + settling a channel against cache.'s
 * CacheSellerDelegation. Used during the demo to show USDC landing on the
 * vault in real time.
 *
 * Flow:
 *   1. Read env: BUYER_PRIVATE_KEY, VAULT_ADDRESS, DELEGATION_ADDRESS,
 *      BASE_RPC_URL, USDC_ADDRESS, ANTSEED_DEPOSITS_ADDRESS,
 *      ANTSEED_CHANNELS_ADDRESS
 *   2. Deposit 1 USDC from the buyer EOA into AntseedDeposits (one-time setup)
 *   3. Sign an EIP-712 ReserveAuth for a 1-USDC channel against the delegation
 *   4. Sign an EIP-712 SpendingAuth for 0.5 USDC cumulative settle
 *   5. Print the signatures + auths in a format the seller-operator
 *      (CacheSellerDelegation operator EOA OR the Smart Account via 1Shot)
 *      can submit on-chain
 *   6. Optionally — if SELLER_PRIVATE_KEY also set — submit the reserve + settle
 *      txs directly (for fast demo, skipping the relay path)
 *
 * ⚠️ INFERRED endpoint shapes for AntseedDeposits.depositForBuyer() — verify
 * against the live contract on Base mainnet before running. The EIP-712
 * typehashes for ReserveAuth + SpendingAuth are read from AntseedChannels.sol
 * source (already mirrored in contracts/src/external/antseed/).
 *
 * Run (DRY-RUN — prints signed auths, doesn't submit):
 *   npm run demo-buyer
 *
 * Run (submit reserve+settle directly):
 *   CONFIRM_SUBMIT=1 npm run demo-buyer
 */
import "dotenv/config";
import { createPublicClient, createWalletClient, http, parseUnits, encodeAbiParameters, keccak256, encodePacked, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const env = {
  BUYER_PRIVATE_KEY: required("BUYER_PRIVATE_KEY") as Hex,
  VAULT_ADDRESS: required("VAULT_ADDRESS") as Hex,
  DELEGATION_ADDRESS: required("DELEGATION_ADDRESS") as Hex,
  BASE_RPC_URL: required("BASE_RPC_URL"),
  USDC_ADDRESS: required("USDC_ADDRESS") as Hex,
  ANTSEED_DEPOSITS_ADDRESS: required("ANTSEED_DEPOSITS_ADDRESS") as Hex,
  ANTSEED_CHANNELS_ADDRESS: required("ANTSEED_CHANNELS_ADDRESS") as Hex,
  CHANNEL_MAX_USDC: optional("CHANNEL_MAX_USDC") ?? "1.00",   // dollars
  CHANNEL_SETTLE_USDC: optional("CHANNEL_SETTLE_USDC") ?? "0.50",
};

const CONFIRM_SUBMIT = process.env.CONFIRM_SUBMIT === "1" || process.argv.includes("--submit");

function required(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env: ${k}`);
  return v;
}
function optional(k: string): string | undefined {
  const v = process.env[k];
  return v && v.length > 0 ? v : undefined;
}

// EIP-712 typehashes (from contracts/src/external/antseed/AntseedChannels.sol)
const RESERVE_AUTH_TYPEHASH = keccak256(
  Buffer.from("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)")
);
const SPENDING_AUTH_TYPEHASH = keccak256(
  Buffer.from("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)")
);

async function main() {
  const buyer = privateKeyToAccount(env.BUYER_PRIVATE_KEY);
  const publicClient = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL) });
  const walletClient = createWalletClient({ account: buyer, chain: base, transport: http(env.BASE_RPC_URL) });

  console.log(`cache. demo buyer @ ${new Date().toISOString()}`);
  console.log(`  Buyer:      ${buyer.address}`);
  console.log(`  Delegation: ${env.DELEGATION_ADDRESS} (the seller)`);
  console.log(`  Vault:      ${env.VAULT_ADDRESS}`);
  console.log(`  Channel:    max=$${env.CHANNEL_MAX_USDC}, settle=$${env.CHANNEL_SETTLE_USDC}`);
  console.log("");

  // ---- 1. Salt + channel ID ----
  const salt = `0x${Math.floor(Math.random() * 1e15).toString(16).padStart(64, "0")}` as Hex;
  // channelId = keccak256(abi.encode(buyer, seller, salt))
  const channelId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "bytes32" }],
      [buyer.address, env.DELEGATION_ADDRESS, salt]
    )
  );
  console.log(`  Channel ID: ${channelId}`);

  // ---- 2. Build the EIP-712 typed data ----
  const maxAmount = parseUnits(env.CHANNEL_MAX_USDC, 6);
  const settleAmount = parseUnits(env.CHANNEL_SETTLE_USDC, 6);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600); // 1 hour from now

  // metadataHash — keccak256 of the metadata blob. For demo, use a fixed string.
  const metadata = Buffer.from(JSON.stringify({
    inputTokens: 100,
    outputTokens: 200,
    latencyMs: 1500,
    requestCount: 1,
  }));
  const metadataHash = keccak256(metadata);

  // Domain (AntseedChannels EIP712 domain — name="AntseedChannels", version="1")
  const domain = {
    name: "AntseedChannels",
    version: "1",
    chainId: 8453,
    verifyingContract: env.ANTSEED_CHANNELS_ADDRESS,
  };

  // ---- 3. Sign ReserveAuth ----
  console.log("\n[1/3] Signing ReserveAuth...");
  const reserveAuthSig = await walletClient.signTypedData({
    domain,
    types: {
      ReserveAuth: [
        { name: "channelId", type: "bytes32" },
        { name: "maxAmount", type: "uint128" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "ReserveAuth",
    message: { channelId, maxAmount, deadline },
  });
  console.log(`  ✓ ReserveAuth: ${reserveAuthSig.slice(0, 18)}…${reserveAuthSig.slice(-6)}`);

  // ---- 4. Sign SpendingAuth ----
  console.log("\n[2/3] Signing SpendingAuth...");
  const spendingAuthSig = await walletClient.signTypedData({
    domain,
    types: {
      SpendingAuth: [
        { name: "channelId", type: "bytes32" },
        { name: "cumulativeAmount", type: "uint256" },
        { name: "metadataHash", type: "bytes32" },
      ],
    },
    primaryType: "SpendingAuth",
    message: { channelId, cumulativeAmount: settleAmount, metadataHash },
  });
  console.log(`  ✓ SpendingAuth: ${spendingAuthSig.slice(0, 18)}…${spendingAuthSig.slice(-6)}`);

  // ---- 5. Print the txs the seller-operator should submit ----
  console.log("\n[3/3] Seller-operator submission payload:");
  console.log("");
  console.log("Reserve call:");
  console.log(`  delegation.reserve(${buyer.address}, ${salt}, ${maxAmount}, ${deadline}, ${reserveAuthSig})`);
  console.log("");
  console.log("Settle call:");
  console.log(`  delegation.settle(${channelId}, ${settleAmount}, 0x${metadata.toString("hex")}, ${spendingAuthSig})`);
  console.log("");

  if (!CONFIRM_SUBMIT) {
    console.log("⛔ DRY-RUN — auths printed but NOT submitted.");
    console.log("   Pass --submit OR CONFIRM_SUBMIT=1 to fire the seller-operator txs.");
    console.log("");
    console.log("   For the hackathon demo, you'd then:");
    console.log("   - Switch to a terminal running the seller-operator (Smart Account + 1Shot)");
    console.log("   - Submit `delegation.reserve(...)` via relay-settle.ts pattern");
    console.log("   - Submit `delegation.settle(...)` via relay-settle.ts pattern");
    console.log("   - Watch USDC land on vault address in Basescan");
    return;
  }

  // ---- 6. Optionally: submit directly (for fast demo) ----
  // TODO: if SELLER_PRIVATE_KEY env is set, submit reserve + settle directly.
  // For Sprint-4-onwards, the seller path goes through CacheSellerDelegation
  // via the Smart Account + 1Shot relayer (see scripts/relay-settle.ts).
  console.log("⚠️  Direct-submit path not yet wired — use relay-settle.ts from the seller side.");
}

main().catch((e) => {
  console.error("\nFatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});
