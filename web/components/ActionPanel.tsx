"use client";

import { useEffect, useMemo, useState } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useAccount, useWaitForTransactionReceipt, useWriteContract } from "wagmi";
import { formatUnits, parseUnits } from "viem";

import { CardHeading } from "./ui/Card";
import { Tabs, Tab } from "./ui/Tabs";
import { NumberInput } from "./ui/NumberInput";
import { Button } from "./ui/Button";
import { Skeleton } from "./ui/Skeleton";

import {
  usePreviewDeposit,
  usePreviewRedeem,
  useUserPosition,
  useVaultStats,
} from "@/lib/hooks";
import { DIEM_ADDRESS, VAULT_ADDRESS, VAULT_IS_CONFIGURED } from "@/lib/wagmi";
import { erc20Abi, vaultAbi } from "@/lib/abi";
import {
  formatDiem,
  formatVDiem,
  DIEM_DECIMALS,
  VDIEM_DECIMALS,
} from "@/lib/format";

type Mode = "deposit" | "withdraw";

/// Safely parse a decimal string to a uint256 bigint at the given decimals.
/// Used for DIEM (18dp) in deposit mode and vDIEM (24dp) in withdraw mode —
/// these are NOT interchangeable because the vault uses an OZ decimalsOffset
/// of 6 (see lib/format.ts for the full explanation). Returns undefined for
/// empty / unparseable input.
function tryParseUnits(s: string, decimals: number): bigint | undefined {
  if (!s || s === "." || s === "0") return undefined;
  try {
    const v = parseUnits(s as `${number}`, decimals);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

/// Deposit / withdraw panel. No card frame — parent section owns the divider.
export function ActionPanel() {
  const [mode, setMode] = useState<Mode>("deposit");
  const [amount, setAmount] = useState<string>("");

  const { isConnected, address } = useAccount();
  const { refetch: refetchStats } = useVaultStats();
  const { diemBalance, diemAllowance, vaultShares, refetch: refetchUser } =
    useUserPosition();

  // Deposit input is denominated in DIEM (18dp). Withdraw input is denominated
  // in vDIEM (24dp). Parse accordingly so that what the user types matches the
  // raw uint passed to the contract.
  const parseDecimals = mode === "deposit" ? DIEM_DECIMALS : VDIEM_DECIMALS;
  const parsed = useMemo(() => tryParseUnits(amount, parseDecimals), [amount, parseDecimals]);
  const { data: previewShares } = usePreviewDeposit(mode === "deposit" ? parsed : undefined);
  const { data: previewAssets } = usePreviewRedeem(mode === "withdraw" ? parsed : undefined);

  const { writeContractAsync, isPending: isWritePending } = useWriteContract();
  const [pendingTx, setPendingTx] = useState<`0x${string}` | undefined>(undefined);
  const [pendingLabel, setPendingLabel] = useState<string>("");
  const { isLoading: isMining, isSuccess: txSuccess, isError: txError } =
    useWaitForTransactionReceipt({ hash: pendingTx });

  // Refresh state after a tx confirms. (A side effect — must be useEffect, not
  // useMemo: React may discard memo results, which would drop the refetch.)
  useEffect(() => {
    if (txSuccess) {
      refetchStats();
      refetchUser();
      setPendingTx(undefined);
      setPendingLabel("");
      setAmount("");
    }
  }, [txSuccess, refetchStats, refetchUser]);

  const isBusy = isWritePending || isMining;

  // ─── Vault-not-configured short-circuit ─────────────────────────────────

  if (!VAULT_IS_CONFIGURED) {
    return (
      <div>
        <CardHeading>Action</CardHeading>
        <div className="text-sm text-muted leading-[1.6]">
          Vault contract not configured. Set{" "}
          <code className="mono text-text">NEXT_PUBLIC_VAULT_ADDRESS</code> in
          your <code className="mono text-text">.env.local</code> and restart.
        </div>
      </div>
    );
  }

  // ─── Wallet-not-connected short-circuit ─────────────────────────────────

  if (!isConnected) {
    return (
      <div>
        <Tabs>
          <Tab active={mode === "deposit"} onClick={() => setMode("deposit")}>Deposit</Tab>
          <Tab active={mode === "withdraw"} onClick={() => setMode("withdraw")}>Withdraw</Tab>
        </Tabs>
        <div className="mt-4 text-sm text-muted">Connect a wallet to {mode}.</div>
        <div className="mt-4">
          <ConnectButton />
        </div>
        <CooldownDisclosure />
      </div>
    );
  }

  // ─── Deposit branch ─────────────────────────────────────────────────────

  if (mode === "deposit") {
    const balance = diemBalance ?? 0n;
    const allowance = diemAllowance ?? 0n;
    const needsApproval = parsed !== undefined && allowance < parsed;
    const exceedsBalance = parsed !== undefined && parsed > balance;

    // MAX must be the EXACT balance, not the display string: formatDiem rounds
    // to 4dp, and a balance like 0.499999999999999999 rounds UP to "0.5000" —
    // 1 wei more than the wallet holds, so the guard flips to "Insufficient
    // DIEM" the moment MAX is pressed. formatUnits is lossless and parseUnits
    // round-trips it to the precise wei amount.
    const onMax = () => setAmount(formatUnits(balance, DIEM_DECIMALS));

    const handleApprove = async () => {
      if (!parsed) return;
      try {
        const hash = await writeContractAsync({
          address: DIEM_ADDRESS,
          abi: erc20Abi,
          functionName: "approve",
          args: [VAULT_ADDRESS, parsed],
        });
        setPendingLabel("Approving DIEM…");
        setPendingTx(hash);
      } catch {
        /* user rejected or rpc error — ignore, button re-enables */
      }
    };

    const handleDeposit = async () => {
      if (!parsed || !address) return;
      try {
        const hash = await writeContractAsync({
          address: VAULT_ADDRESS,
          abi: vaultAbi,
          functionName: "deposit",
          args: [parsed, address],
        });
        setPendingLabel("Depositing DIEM…");
        setPendingTx(hash);
      } catch {
        /* ignore */
      }
    };

    let cta: React.ReactNode;
    if (isBusy) cta = <Button disabled>{pendingLabel || "Pending…"}</Button>;
    else if (parsed === undefined) cta = <Button disabled>Enter an amount</Button>;
    else if (exceedsBalance) cta = <Button disabled>Insufficient DIEM</Button>;
    else if (needsApproval)
      cta = <Button onClick={handleApprove}>Approve DIEM</Button>;
    else cta = <Button onClick={handleDeposit}>Deposit DIEM</Button>;

    return (
      <div>
        <Tabs>
          <Tab active onClick={() => setMode("deposit")}>Deposit</Tab>
          <Tab onClick={() => setMode("withdraw")}>Withdraw</Tab>
        </Tabs>

        <NumberInput value={amount} onChange={setAmount} symbol="DIEM" onMax={onMax} />

        <div className="flex justify-between text-xs text-muted mt-3 px-1">
          <span>Wallet balance</span>
          <span className="tabular">
            {diemBalance === undefined ? (
              <Skeleton width="80px" />
            ) : (
              <>{formatDiem(diemBalance, 4)} DIEM</>
            )}
          </span>
        </div>

        <Preview
          rows={[
            [
              "You'll receive",
              parsed === undefined ? (
                "—"
              ) : previewShares === undefined ? (
                <Skeleton width="100px" />
              ) : (
                // vDIEM (24dp): formatVDiem makes "0.1 DIEM in" display as "0.1 vDIEM out".
                `${formatVDiem(previewShares as bigint, 4)} vDIEM`
              ),
            ],
            ["Network fee (est.)", "≈ $0.01"],
          ]}
        />

        <div className="mt-6">{cta}</div>

        {txError ? <ErrorLine /> : null}

        <CooldownDisclosure />
      </div>
    );
  }

  // ─── Withdraw branch ────────────────────────────────────────────────────

  const shareBalance = vaultShares ?? 0n;
  const exceedsShares = parsed !== undefined && parsed > shareBalance;
  // vDIEM has 24 decimals on-chain — MAX must render in those units AND at
  // full precision: the old 6dp display string either rounded up past the
  // real balance (tripping the insufficient guard) or down (stranding dust
  // shares so MAX never fully exited). formatUnits is exact both ways.
  const onMaxShares = () => setAmount(formatUnits(shareBalance, VDIEM_DECIMALS));

  const handleRedeem = async () => {
    if (!parsed) return;
    try {
      const hash = await writeContractAsync({
        address: VAULT_ADDRESS,
        abi: vaultAbi,
        functionName: "requestRedeem",
        args: [parsed],
      });
      setPendingLabel("Requesting redeem…");
      setPendingTx(hash);
    } catch {
      /* ignore */
    }
  };

  let cta: React.ReactNode;
  if (isBusy) cta = <Button disabled>{pendingLabel || "Pending…"}</Button>;
  else if (parsed === undefined) cta = <Button disabled>Enter an amount</Button>;
  else if (exceedsShares) cta = <Button disabled>Insufficient vDIEM</Button>;
  else cta = <Button onClick={handleRedeem}>Request redeem</Button>;

  return (
    <div>
      <Tabs>
        <Tab onClick={() => setMode("deposit")}>Deposit</Tab>
        <Tab active onClick={() => setMode("withdraw")}>Withdraw</Tab>
      </Tabs>

      <NumberInput value={amount} onChange={setAmount} symbol="vDIEM" onMax={onMaxShares} />

      <div className="flex justify-between text-xs text-muted mt-3 px-1">
        <span>Your vDIEM</span>
        <span className="tabular">
          {vaultShares === undefined ? (
            <Skeleton width="80px" />
          ) : (
            // vDIEM (24dp) — formatVDiem matches what MetaMask + Basescan show.
            <>{formatVDiem(vaultShares, 4)} vDIEM</>
          )}
        </span>
      </div>

      <Preview
        rows={[
          [
            "Reserves at request",
            parsed === undefined ? (
              "—"
            ) : previewAssets === undefined ? (
              <Skeleton width="100px" />
            ) : (
              `${formatDiem(previewAssets as bigint, 6)} DIEM`
            ),
          ],
          ["Network fee (est.)", "≈ $0.01"],
        ]}
      />

      <div className="mt-6">{cta}</div>

      {txError ? <ErrorLine /> : null}

      <CooldownDisclosure />
    </div>
  );
}

function Preview({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <div className="mt-5 py-4 border-t border-border">
      {rows.map(([label, value], i) => (
        <div key={i} className="flex justify-between text-sm py-1">
          <span className="text-muted">{label}</span>
          <span className="tabular">{value}</span>
        </div>
      ))}
    </div>
  );
}

function CooldownDisclosure() {
  return (
    <div className="mt-5 text-xs text-subtle leading-[1.6]">
      Withdrawals are batched daily. From request to claim, expect 1–2 days
      (up to 24h waiting for the next batch flush, then Venice&apos;s 24h
      unstake cooldown).
    </div>
  );
}

function ErrorLine() {
  return (
    <div className="mt-3 text-xs text-danger">
      Transaction failed or was rejected.
    </div>
  );
}
