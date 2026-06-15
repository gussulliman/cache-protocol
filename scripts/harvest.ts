/**
 * Cron-friendly harvest keeper.
 *
 * Reads the vault's USDC balance. If above HARVEST_MIN_USDC, calls vault.harvest(amountIn).
 * Slippage is enforced on-chain (the contract calls the SlipStream Quoter and rejects swaps
 * worse than vault.maxHarvestSlippageBps from the quote). This script logs the off-chain quote
 * for human-readable visibility.
 *
 * Harvest is PERMISSIONED — the OPERATOR_PRIVATE_KEY here must match vault.keeper() or be the
 * Safe owner. Configure BASE_RPC_URL to a private-mempool-capable endpoint to avoid sandwich MEV
 * on the harvest tx.
 *
 * Run:    pnpm tsx harvest.ts
 * Cron:   0 * * * *  cd /opt/cache/scripts && pnpm tsx harvest.ts >> harvest.log 2>&1
 */
import {erc20Abi, formatUnits, parseAbi} from "viem";
import {env} from "./lib/env.js";
import {publicClient, USDC_ADDRESS, walletClient} from "./lib/viem.js";

async function postHarvestWebhook(
    usdcIn: bigint,
    diemOut: bigint,
    totalAssetsAfter: bigint,
    txHash: `0x${string}`,
): Promise<void> {
    const webhook = process.env.HARVEST_DISCORD_WEBHOOK;
    if (!webhook) return;
    const body = {
        embeds: [
            {
                title: "🌾 Harvest complete",
                color: 0x10b981,
                fields: [
                    {name: "USDC in", value: `$${formatUnits(usdcIn, 6)}`, inline: true},
                    {name: "DIEM out", value: `${formatUnits(diemOut, 18).slice(0, 12)} DIEM`, inline: true},
                    {name: "Total assets", value: `${formatUnits(totalAssetsAfter, 18).slice(0, 12)} DIEM`, inline: true},
                    {name: "Tx", value: `[Basescan](https://basescan.org/tx/${txHash})`},
                ],
            },
        ],
    };
    try {
        const res = await fetch(webhook, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
        if (!res.ok) console.warn(`Discord webhook failed: ${res.status}`);
    } catch (e) {
        console.warn(`Discord webhook error: ${(e as Error).message}`);
    }
}

const DIEM_ADDRESS = "0xF4d97F2da56e8c3098f3a8D538DB630A2606a024" as const;
/// Aerodrome SlipStream Quoter on Base.
const SLIPSTREAM_QUOTER = "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0" as const;
/// tickSpacing of the USDC/DIEM SlipStream pool.
const POOL_TICK_SPACING = 100;

const vaultAbi = parseAbi([
    "function harvest(uint256 amountIn) external returns (uint256)",
    "function totalAssets() external view returns (uint256)",
    "function maxHarvestSlippageBps() external view returns (uint16)",
    "event Harvested(uint256 usdcIn, uint256 diemOut)",
]);

const quoterAbi = parseAbi([
    "struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; int24 tickSpacing; uint160 sqrtPriceLimitX96; }",
    "function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

async function quoteDiemOut(usdcIn: bigint): Promise<bigint> {
    const {result} = await publicClient.simulateContract({
        address: SLIPSTREAM_QUOTER,
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        args: [
            {
                tokenIn: USDC_ADDRESS,
                tokenOut: DIEM_ADDRESS,
                amountIn: usdcIn,
                tickSpacing: POOL_TICK_SPACING,
                sqrtPriceLimitX96: 0n,
            },
        ],
    });
    return result[0];
}

async function main() {
    const usdcBalance = await publicClient.readContract({
        address: USDC_ADDRESS,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [env.vaultAddress],
    });

    console.log(`Vault USDC balance: $${formatUnits(usdcBalance, 6)}`);

    if (usdcBalance < env.harvestMinUsdc) {
        console.log(`Below threshold ($${formatUnits(env.harvestMinUsdc, 6)}). Skipping.`);
        return;
    }

    const expectedDiem = await quoteDiemOut(usdcBalance);
    if (expectedDiem === 0n) {
        console.error("SlipStream quote returned 0 DIEM — pool may be empty. Aborting.");
        process.exit(2);
    }
    const maxSlippageBps = await publicClient.readContract({
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "maxHarvestSlippageBps",
    });
    const onchainFloor = (expectedDiem * (10000n - BigInt(maxSlippageBps))) / 10000n;
    console.log(
        `Quote: ${formatUnits(expectedDiem, 18)} DIEM | on-chain floor (${maxSlippageBps}bps): ${formatUnits(onchainFloor, 18)} DIEM`,
    );

    const totalAssetsBefore = await publicClient.readContract({
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "totalAssets",
    });
    console.log(`totalAssets before: ${formatUnits(totalAssetsBefore, 18)} DIEM`);

    // Pin amountIn to the balance we just observed. If more USDC arrives between simulate and
    // inclusion, it harvests next cycle. Slippage is enforced on-chain by the contract.
    console.log(`\nSimulating harvest (amountIn=${formatUnits(usdcBalance, 6)} USDC)...`);
    const {request, result: diemOut} = await publicClient.simulateContract({
        account: walletClient.account,
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "harvest",
        args: [usdcBalance],
    });
    console.log(`  simulated DIEM out: ${formatUnits(diemOut, 18)}`);

    console.log(`\nSending harvest tx...`);
    const hash = await walletClient.writeContract(request);
    console.log(`  tx: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({hash});
    console.log(`  ✓ confirmed in block ${receipt.blockNumber}, gas ${receipt.gasUsed}`);

    const totalAssetsAfter = await publicClient.readContract({
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "totalAssets",
    });
    console.log(
        `\ntotalAssets after:  ${formatUnits(totalAssetsAfter, 18)} DIEM  (+${formatUnits(totalAssetsAfter - totalAssetsBefore, 18)})`,
    );

    await postHarvestWebhook(usdcBalance, diemOut, totalAssetsAfter, hash);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
