import {createPublicClient, createWalletClient, http} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {base} from "viem/chains";
import {env} from "./env.js";

export const account = privateKeyToAccount(env.operatorPrivateKey);

export const publicClient = createPublicClient({
    chain: base,
    transport: http(env.baseRpcUrl),
});

export const walletClient = createWalletClient({
    account,
    chain: base,
    transport: http(env.baseRpcUrl),
});

export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
