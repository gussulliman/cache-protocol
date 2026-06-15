import { http } from "wagmi";
import { base } from "wagmi/chains";
import { getDefaultConfig } from "@rainbow-me/rainbowkit";

const projectId =
  process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || "00000000000000000000000000000000";
// Default RPC: publicnode allows eth_getLogs spans up to 50k blocks, which the
// dashboard's chunked event scans rely on (mainnet.base.org caps at 10k and
// errors). Override with NEXT_PUBLIC_BASE_RPC_URL for a dedicated provider.
const rpcUrl = process.env.NEXT_PUBLIC_BASE_RPC_URL || "https://base.publicnode.com";

export const wagmiConfig = getDefaultConfig({
  appName: "cache.",
  projectId,
  chains: [base],
  transports: {
    [base.id]: http(rpcUrl),
  },
  ssr: true,
});

export const VAULT_ADDRESS =
  (process.env.NEXT_PUBLIC_VAULT_ADDRESS as `0x${string}`) ||
  ("0x0000000000000000000000000000000000000000" as const);

export const DIEM_ADDRESS = "0xF4d97F2da56e8c3098f3a8D538DB630A2606a024" as const;
export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

// SlipStream USDC/DIEM pool on Base. token0 = USDC (6dp), token1 = DIEM (18dp).
// Used only for a cosmetic spot-price display in the UI.
export const USDC_DIEM_POOL = "0xBc3231036Ee1ECa03E5F67FEceDC640D21610823" as const;

export const VAULT_IS_CONFIGURED =
  !!process.env.NEXT_PUBLIC_VAULT_ADDRESS &&
  process.env.NEXT_PUBLIC_VAULT_ADDRESS !==
    "0x0000000000000000000000000000000000000000";
