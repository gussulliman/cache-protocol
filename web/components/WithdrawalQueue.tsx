"use client";

import { useEffect, useState } from "react";
import { useAccount, useWaitForTransactionReceipt, useWriteContract } from "wagmi";
import { CardHeading, Section } from "./ui/Card";
import { Skeleton } from "./ui/Skeleton";
import { useUserBatches, useVaultStats, type UserBatch } from "@/lib/hooks";
import { VAULT_ADDRESS, VAULT_IS_CONFIGURED } from "@/lib/wagmi";
import { vaultAbi } from "@/lib/abi";
import { formatDiem, formatDuration } from "@/lib/format";

/// Per-batch withdrawal status + the final Withdraw affordance. The middle steps
/// of the redemption lifecycle (flush + drain) are now automated by the
/// batch-advance cron (scripts/advance-batches.ts), so users never touch protocol
/// plumbing — their request moves through clear status text and a Withdraw button
/// lights up once the DIEM is finalized and claimable.
///
/// Renders its own `<Section>` (with the hairline divider) only when there's
/// actually something to show, so the page doesn't end up with an orphan border
/// line for users who have no pending withdrawals.
export function WithdrawalQueue() {
  const { isConnected } = useAccount();
  const { batches, isLoading, refetch } = useUserBatches();
  const { refetch: refetchStats } = useVaultStats();

  if (!VAULT_IS_CONFIGURED || !isConnected) return null;

  if (isLoading && batches.length === 0) {
    return (
      <Section>
        <CardHeading>Withdrawal queue</CardHeading>
        <div className="flex justify-between items-center py-3">
          <div className="flex flex-col gap-2">
            <Skeleton width="140px" height="18px" />
            <Skeleton width="200px" height="12px" />
          </div>
          <Skeleton width="80px" height="24px" />
        </div>
      </Section>
    );
  }

  if (batches.length === 0) return null;

  return (
    <Section>
      <CardHeading>Withdrawal queue</CardHeading>
      {batches.map((b) => (
        <BatchRow
          key={b.batchId}
          batch={b}
          onTxConfirmed={() => {
            refetch();
            refetchStats();
          }}
        />
      ))}
    </Section>
  );
}

/// Stage of a batch in the async redemption lifecycle. `flush` and `drain` are
/// cron-driven (not user actions); only `withdraw` is user-initiated.
type Stage = "queued" | "unstaking" | "finalizing" | "withdrawable";

function stageOf(batch: UserBatch, now: number): Stage {
  if (batch.flushedAt === 0) return "queued";
  if (!batch.drained && now < batch.cooldownEnd) return "unstaking";
  if (!batch.drained) return "finalizing";
  return "withdrawable";
}

function BatchRow({
  batch,
  onTxConfirmed,
}: {
  batch: UserBatch;
  onTxConfirmed: () => void;
}) {
  const { writeContractAsync, isPending: writePending } = useWriteContract();
  const [pendingTx, setPendingTx] = useState<`0x${string}` | undefined>();
  const { isLoading: mining, isSuccess: confirmed } = useWaitForTransactionReceipt({
    hash: pendingTx,
  });

  useEffect(() => {
    if (confirmed) {
      onTxConfirmed();
      setPendingTx(undefined);
    }
  }, [confirmed, onTxConfirmed]);

  const isBusy = writePending || mining;
  const now = Math.floor(Date.now() / 1000);
  const stage = stageOf(batch, now);

  // Status copy — the queued/unstaking/finalizing states are all handled
  // automatically by the cron, so the copy reassures rather than prompting action.
  const statusText: Record<Stage, string> = {
    queued: `Batch #${batch.batchId} — queued, processing within ~24h`,
    unstaking: `Batch #${batch.batchId} — unstaking, ready in ${formatDuration(batch.cooldownEnd - now)}`,
    finalizing: `Batch #${batch.batchId} — finalizing…`,
    withdrawable: `Batch #${batch.batchId} — ready to withdraw`,
  };

  // Short non-interactive label shown while the protocol processes the batch.
  const processingLabel: Record<Exclude<Stage, "withdrawable">, string> = {
    queued: "Queued",
    unstaking: "Unstaking",
    finalizing: "Finalizing",
  };

  const onWithdraw = async () => {
    try {
      const hash = await writeContractAsync({
        address: VAULT_ADDRESS,
        abi: vaultAbi,
        functionName: "claimRedeem",
        args: [batch.batchId],
      });
      setPendingTx(hash);
    } catch {
      /* user rejected or rpc error — ignore, button re-enables */
    }
  };

  return (
    <div className="flex justify-between items-center py-4 border-b border-border last:border-b-0">
      <div className="flex flex-col gap-1">
        <span className="font-display text-xl tabular">
          {formatDiem(batch.userAssets, 4)} <span className="text-subtle text-base">DIEM</span>
        </span>
        <span className="text-xs text-muted">{statusText[stage]}</span>
      </div>
      {stage === "withdrawable" ? (
        <button
          onClick={onWithdraw}
          disabled={isBusy}
          className="text-2xs uppercase tracking-label px-3 py-2 rounded-chip border cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors text-text border-text hover:opacity-80"
        >
          {isBusy ? "Pending…" : "Withdraw →"}
        </button>
      ) : (
        <div className="text-2xs uppercase tracking-label px-3 py-2 rounded-chip border text-muted border-border">
          {processingLabel[stage]}
        </div>
      )}
    </div>
  );
}
