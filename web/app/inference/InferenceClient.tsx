"use client";

/// Depositor-facing client for cache. inference (HYBRID).
///
/// Page spine (always visible): headline → three-step strip → state panel.
/// State machine:
///   disconnected      → step 1 · connect the wallet that holds vDIEM
///   connected_no_key  → step 2 · issue a key (primary) / unlock stored (optional)
///   setup_in_progress → step 2 · SIWE preview — the signature is issuance-only
///   setup_success     → key shown ONCE; browser save is opt-in, not the default
///   has_key           → step 3 · use-anywhere panel first, then quota / key / root
///   revoking          → confirmation modal
///
/// Design decisions this file encodes (verified against proxy/src, 2026-06-12):
///   (a) the three-step strip makes the whole flow legible before connecting;
///   (b) quota copy states plainly that the proxy re-snapshots vDIEM balances at
///       every UTC midnight (proxy/src/routes/completions.ts) — transfer your
///       shares away and next epoch's quota is zero while the key stays valid;
///   (c) the key is a portable bearer token for an OpenAI-compatible API — the
///       base URL and ready-to-copy snippets (curl / OpenAI SDK / app config)
///       lead the dashboard; encrypted browser storage is a convenience only;
///   (d) re-issuing on any device is the happy path: the SIWE signature is used
///       for issuance only, and issuing a new key does NOT revoke old ones —
///       every key draws from the same per-depositor quota
///       (proxy/src/routes/setup.ts: "prior keys stay valid until revoked").

import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount, useSignMessage } from "wagmi";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { Section } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Tab, Tabs } from "@/components/ui/Tabs";
import { useCacheAccount, useIsSmartAccount, useVDiemShare } from "@/lib/hooks";
import { formatUsd, formatVDiem } from "@/lib/format";
import {
  buildSiweMessage,
  fetchNonce,
  postRevoke,
  postSetup,
  INFERENCE_BASE_URL,
  SIWE_STATEMENT,
  type SetupResponse,
} from "@/lib/inference";
import {
  KEYSTORE_DOMAIN_MESSAGE,
  clearStoredKey,
  hasStoredKey,
  loadDecryptedKey,
  saveEncryptedKey,
} from "@/lib/keystore";

type Status =
  | "disconnected"
  | "connected_no_key"
  | "setup_in_progress"
  | "setup_success"
  | "has_key"
  | "revoking";

export function InferenceClient() {
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();

  const [apiKey, setApiKey] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "setup_in_progress" | "setup_success" | "revoking">(
    "idle",
  );
  const [setupResult, setSetupResult] = useState<SetupResponse | null>(null);
  const [storedKeyExists, setStoredKeyExists] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const share = useVDiemShare(address);
  const { account, error: accountError, refresh: refreshAccount } = useCacheAccount(apiKey);
  // Smart-contract wallets (incl. 7702-delegated EOAs) often sign
  // non-deterministically, so the sign-to-derive keystore can't round-trip —
  // we don't offer persistence for them. Re-issuing is the normal path anyway.
  const isSmartAccount = useIsSmartAccount(address);

  // Reset to a clean per-wallet state whenever the connected account changes.
  useEffect(() => {
    setApiKey(null);
    setSetupResult(null);
    setPhase("idle");
    setError(null);
    setStoredKeyExists(address ? hasStoredKey(address) : false);
  }, [address, isConnected]);

  const status: Status =
    !isConnected || !address
      ? "disconnected"
      : phase === "setup_in_progress"
        ? "setup_in_progress"
        : phase === "setup_success"
          ? "setup_success"
          : phase === "revoking"
            ? "revoking"
            : apiKey
              ? "has_key"
              : "connected_no_key";

  const stage: 1 | 2 | 3 =
    status === "disconnected" ? 1 : status === "has_key" || status === "revoking" ? 3 : 2;

  // ─── actions ──────────────────────────────────────────────────────────────

  async function handleSetup() {
    if (!address) return;
    setError(null);
    setBusy(true);
    setPhase("setup_in_progress");
    try {
      const { nonce, ttlSeconds } = await fetchNonce();
      const message = buildSiweMessage(address, nonce, ttlSeconds);
      const signature = await signMessageAsync({ message });
      const result = await postSetup(message, signature);
      setSetupResult(result);
      setApiKey(result.apiKey);
      setPhase("setup_success");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("idle");
    } finally {
      setBusy(false);
    }
  }

  // Default exit from the setup_success modal: no persistence, no extra
  // signature. The key works everywhere regardless; re-issuing later is cheap.
  function handleContinue() {
    setSetupResult(null);
    setPhase("idle");
  }

  // Optional: encrypt the key into localStorage behind one more signature.
  async function persistKey(): Promise<boolean> {
    if (!address || !apiKey) return false;
    const signature = await signMessageAsync({ message: KEYSTORE_DOMAIN_MESSAGE });
    await saveEncryptedKey(address, apiKey, signature);
    setStoredKeyExists(true);
    return true;
  }

  // From the setup_success modal: persist, then continue either way.
  async function handleSaveAndContinue() {
    setBusy(true);
    setError(null);
    try {
      await persistKey();
    } catch {
      setError(
        "Key not saved to this browser — it still works everywhere you've copied it. Save again from the dashboard, or just re-issue next visit.",
      );
    } finally {
      setSetupResult(null);
      setPhase("idle");
      setBusy(false);
    }
  }

  // From the dashboard key panel.
  async function handleSaveToBrowser() {
    setBusy(true);
    setError(null);
    try {
      await persistKey();
    } catch {
      setError("Key not saved — the signature was declined or storage failed.");
    } finally {
      setBusy(false);
    }
  }

  function handleForgetStored() {
    if (!address) return;
    clearStoredKey(address);
    setStoredKeyExists(false);
  }

  async function handleUnlock() {
    if (!address) return;
    setError(null);
    setBusy(true);
    try {
      const signature = await signMessageAsync({ message: KEYSTORE_DOMAIN_MESSAGE });
      const key = await loadDecryptedKey(address, signature);
      if (!key) {
        setError("No stored key found for this wallet.");
        setStoredKeyExists(false);
      } else {
        setApiKey(key);
      }
    } catch {
      // Smart-account signatures usually aren't reproducible, so a blob stored
      // before a wallet upgrade (EOA → smart account) is undecryptable. Name
      // the cause instead of leaving a generic failure.
      setError(
        isSmartAccount
          ? "This wallet is a smart account — it can't reproduce the signature that encrypted the stored key. Issue a fresh key instead; that's the normal path."
          : "Could not decrypt the stored key with this wallet.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke() {
    if (!address || !apiKey) return;
    setBusy(true);
    setError(null);
    try {
      await postRevoke(apiKey);
      clearStoredKey(address);
      setApiKey(null);
      setStoredKeyExists(false);
      setPhase("idle");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("idle");
    } finally {
      setBusy(false);
    }
  }

  // ─── render ────────────────────────────────────────────────────────────────

  return (
    <div data-testid="inference-client" data-status={status}>
      <header className="mb-10">
        <h1 className="font-display text-4xl md:text-5xl leading-none tracking-wordmark text-text">
          cache. inference
        </h1>
        <p className="text-muted mt-3 max-w-[56ch]">
          Free inference up to your vDIEM share. Yield on the rest.
        </p>
        <p className="text-sm text-subtle mt-2 max-w-[60ch]">
          Hold vDIEM and a slice of the vault&apos;s daily Venice allowance is
          yours to spend through an OpenAI-compatible API. Your quota is your
          share of the vault, re-snapshotted every UTC midnight.
        </p>
      </header>

      <StepsStrip stage={stage} />

      {error ? (
        <p role="alert" className="text-sm text-danger mb-6 max-w-[60ch]">
          {error}
        </p>
      ) : null}

      {status === "disconnected" ? <Disconnected /> : null}

      {status === "connected_no_key" ? (
        <ConnectedNoKey
          balance={share.balance}
          pct={share.pct}
          storedKeyExists={storedKeyExists}
          busy={busy}
          onSetup={handleSetup}
          onUnlock={handleUnlock}
        />
      ) : null}

      {status === "setup_in_progress" && address ? (
        <SetupInProgress address={address} />
      ) : null}

      {status === "setup_success" && setupResult ? (
        <SetupSuccessModal
          apiKey={setupResult.apiKey}
          smartAccount={isSmartAccount === true}
          busy={busy}
          onContinue={handleContinue}
          onSaveAndContinue={handleSaveAndContinue}
        />
      ) : null}

      {status === "has_key" && apiKey ? (
        <HasKey
          apiKey={apiKey}
          balance={share.balance}
          pct={share.pct}
          account={account}
          accountError={accountError}
          storedKeyExists={storedKeyExists}
          smartAccount={isSmartAccount === true}
          busy={busy}
          onRefresh={refreshAccount}
          onSaveToBrowser={handleSaveToBrowser}
          onForgetStored={handleForgetStored}
          onStartRevoke={() => setPhase("revoking")}
        />
      ) : null}

      {status === "revoking" && apiKey ? (
        <RevokeModal busy={busy} onCancel={() => setPhase("idle")} onConfirm={handleRevoke} />
      ) : null}

      <InferenceFooter />
    </div>
  );
}

// ─── page spine ───────────────────────────────────────────────────────────────

const STEPS = [
  {
    title: "Connect",
    body: "the wallet that holds your vDIEM.",
  },
  {
    title: "Sign once",
    body: "one gasless signature proves ownership — you get an API key.",
  },
  {
    title: "Use it anywhere",
    body: "point any OpenAI-compatible client at the proxy.",
  },
] as const;

/// Three-step strip, always visible. `stage` is the 1-based current step;
/// earlier steps render as done, later ones as upcoming.
function StepsStrip({ stage }: { stage: 1 | 2 | 3 }) {
  return (
    <ol className="grid md:grid-cols-3 gap-4 md:gap-6 mb-10 list-none p-0">
      {STEPS.map((step, i) => {
        const n = i + 1;
        const state = n < stage ? "done" : n === stage ? "current" : "upcoming";
        return (
          <li key={step.title} className="flex items-start gap-3">
            <span
              aria-hidden
              className={[
                "font-display text-md leading-none w-7 h-7 shrink-0 flex items-center justify-center rounded-input border",
                state === "done"
                  ? "bg-text text-bg border-text"
                  : state === "current"
                    ? "border-border-hover text-text"
                    : "border-border text-subtle",
              ].join(" ")}
            >
              {n}
            </span>
            <span>
              <span
                className={[
                  "block text-xs uppercase tracking-label",
                  state === "upcoming" ? "text-subtle" : "text-text",
                ].join(" ")}
              >
                {step.title}
              </span>
              <span
                className={[
                  "block text-sm mt-1 leading-[1.5]",
                  state === "upcoming" ? "text-subtle" : "text-muted",
                ].join(" ")}
              >
                {step.body}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// ─── shared primitives ───────────────────────────────────────────────────────

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border border-border rounded-input p-5 md:p-6 mb-6">
      <h2 className="text-2xs text-muted uppercase tracking-label mb-4">{title}</h2>
      {children}
    </div>
  );
}

function StatLine({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between py-2 border-b border-border last:border-b-0 gap-4">
      <span className="text-sm text-muted">{label}</span>
      <span className="text-sm text-text tabular">{value}</span>
    </div>
  );
}

function SmallButton({
  children,
  onClick,
  disabled,
  danger,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={[
        "text-2xs uppercase tracking-label px-3 py-2 border rounded-input transition-colors disabled:opacity-40 disabled:cursor-not-allowed",
        danger
          ? "border-border text-danger hover:border-danger"
          : "border-border text-muted hover:border-border-hover hover:text-text",
      ].join(" ")}
    >
      {children}
    </button>
  );
}

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  function copy(text: string) {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        /* clipboard unavailable — user can select manually */
      });
  }
  return [copied, copy];
}

// ─── state views ──────────────────────────────────────────────────────────────

function Disconnected() {
  return (
    <div className="border border-border rounded-input p-6 md:p-8 mb-6">
      <p className="text-muted mb-5 max-w-[56ch]">
        Connect the wallet that holds your vDIEM to see today&apos;s free
        quota and issue an API key.
      </p>
      <div data-testid="connect-slot">
        <ConnectButton />
      </div>
      <p className="text-2xs text-subtle mt-5 leading-[1.6] max-w-[56ch]">
        No vDIEM yet?{" "}
        <Link href="/" className="underline hover:text-text transition-colors">
          Deposit DIEM in the vault
        </Link>{" "}
        first. Quota activates at the first UTC-midnight snapshot after you
        hold vDIEM.
      </p>
    </div>
  );
}

function ConnectedNoKey({
  balance,
  pct,
  storedKeyExists,
  busy,
  onSetup,
  onUnlock,
}: {
  balance: bigint | undefined;
  pct: number | undefined;
  storedKeyExists: boolean;
  busy: boolean;
  onSetup: () => void;
  onUnlock: () => void;
}) {
  return (
    <Panel title="Your status">
      <StatLine label="vDIEM balance" value={formatVDiem(balance, 4)} />
      <StatLine label="Share of vault" value={pct === undefined ? "—" : `${pct.toFixed(2)}%`} />
      <StatLine
        label="Daily quota (today)"
        value={<span className="text-subtle">issue a key to see</span>}
      />

      <div className="mt-6 grid gap-3">
        <Button variant="primary" disabled={busy} onClick={onSetup}>
          {busy ? "Working…" : "Issue API key"}
        </Button>
        {storedKeyExists ? (
          <Button variant="secondary" disabled={busy} onClick={onUnlock}>
            {busy ? "Unlocking…" : "Unlock stored key"}
          </Button>
        ) : null}
      </div>

      <p className="text-2xs text-subtle mt-4 leading-[1.6] max-w-[60ch]">
        One gasless signature proves this wallet holds vDIEM; the proxy then
        issues a bearer API key. The signature is used for issuance only —
        inference requests never touch your wallet. On a new device, issuing a
        fresh key is the normal path: new keys don&apos;t revoke old ones, and
        every key you&apos;ve issued draws from the same daily quota.
      </p>
      {storedKeyExists ? (
        <p className="text-2xs text-subtle mt-2 leading-[1.6] max-w-[60ch]">
          Unlock decrypts the key saved in this browser — same cost, one
          signature. Use it if your tools are already configured with that key.
        </p>
      ) : null}
      <p className="text-2xs text-subtle mt-2 leading-[1.6] max-w-[60ch]">
        Deposited today? You can issue your key right away — your quota
        switches on at the next UTC-midnight snapshot.
      </p>
    </Panel>
  );
}

function SetupInProgress({ address }: { address: `0x${string}` }) {
  return (
    <Panel title="Sign to issue your key">
      <p className="text-sm text-muted mb-4 max-w-[56ch]">
        Approve the signature request in your wallet — no transaction, no gas.
        It is used once, to prove this wallet holds vDIEM; the proxy then
        issues your API key. Inference never asks your wallet for anything
        again. The message your wallet will show:
      </p>
      <pre className="text-2xs text-subtle bg-transparent border border-border rounded-input p-4 whitespace-pre-wrap break-words mono">
        {`${SIWE_STATEMENT}\n\nAddress: ${address}`}
      </pre>
      <p className="text-2xs text-subtle mt-4" role="status">
        Waiting for your signature…
      </p>
    </Panel>
  );
}

function SetupSuccessModal({
  apiKey,
  smartAccount,
  busy,
  onContinue,
  onSaveAndContinue,
}: {
  apiKey: string;
  smartAccount: boolean;
  busy: boolean;
  onContinue: () => void;
  onSaveAndContinue: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [copied, copy] = useCopy();

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Your new API key"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 overflow-y-auto"
    >
      <div className="border border-border-hover rounded-input bg-bg p-6 md:p-8 max-w-[560px] w-full my-auto">
        <h2 className="font-display text-2xl tracking-wordmark uppercase mb-2">Your API key</h2>
        <p className="text-sm text-danger mb-4 max-w-[48ch]">
          Copy it now. The server stores only a hash — it can&apos;t reproduce
          the raw key. It stays copyable from your dashboard this session; lose
          it and you just issue a fresh one (one signature).
        </p>
        <div className="border border-border rounded-input p-4 mb-3 break-all mono text-sm text-text">
          {apiKey}
        </div>
        <button
          onClick={() => copy(apiKey)}
          className="text-xs uppercase tracking-label text-muted hover:text-text transition-colors mb-5"
        >
          {copied ? "Copied ✓" : "Copy key"}
        </button>

        <p className="text-sm text-muted mb-5 max-w-[52ch]">
          This key works from any OpenAI-compatible client — paste it into
          Cursor, OpenWebUI, or a script. You don&apos;t need this browser
          again: if you lose the key, issuing a replacement on any device is
          one signature.
        </p>

        <label className="flex items-start gap-3 text-sm text-muted mb-6 cursor-pointer">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
            className="mt-1"
          />
          <span>I&apos;ve copied my key. I understand the server only keeps a hash of it.</span>
        </label>

        <div className="grid gap-3">
          <Button variant="primary" disabled={!acknowledged || busy} onClick={onContinue}>
            Continue to dashboard
          </Button>
          {!smartAccount ? (
            <>
              <Button
                variant="secondary"
                disabled={!acknowledged || busy}
                onClick={onSaveAndContinue}
              >
                {busy ? "Saving…" : "Save in this browser"}
              </Button>
              <p className="text-2xs text-subtle leading-[1.6] max-w-[52ch]">
                Optional. Encrypts the key into this browser&apos;s storage
                behind one more signature, so next visit you can unlock instead
                of re-issuing. Purely a convenience — skipping it loses nothing.
              </p>
            </>
          ) : (
            <p className="text-2xs text-subtle leading-[1.6] max-w-[52ch]">
              Smart-account wallet: browser save is unavailable (these wallets
              don&apos;t reproduce signatures, which the local encryption
              needs). The key itself works everywhere — keep it in your
              password manager, or just re-issue next visit.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── has_key dashboard ───────────────────────────────────────────────────────

type SnippetKind = "curl" | "python" | "app";

function snippetFor(kind: SnippetKind, key: string): string {
  switch (kind) {
    case "curl":
      return `curl ${INFERENCE_BASE_URL}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "llama-3.3-70b",
    "messages": [{"role": "user", "content": "hi"}],
    "stream": false
  }'`;
    case "python":
      return `from openai import OpenAI

client = OpenAI(
    base_url="${INFERENCE_BASE_URL}",
    api_key="${key}",
)

reply = client.chat.completions.create(
    model="llama-3.3-70b",
    messages=[{"role": "user", "content": "hi"}],
    stream=False,
)
print(reply.choices[0].message.content)`;
    case "app":
      return `# Any OpenAI-compatible app (Cursor, OpenWebUI, …)
Base URL   ${INFERENCE_BASE_URL}
API key    ${key}
Model      llama-3.3-70b
Streaming  off`;
  }
}

function UseAnywherePanel({ apiKey }: { apiKey: string }) {
  const [revealed, setRevealed] = useState(false);
  const [snippet, setSnippet] = useState<SnippetKind>("curl");
  const [urlCopied, copyUrl] = useCopy();
  const [keyCopied, copyKey] = useCopy();
  const [snippetCopied, copySnippet] = useCopy();

  const masked = apiKey.slice(0, 11) + "…" + apiKey.slice(-4);
  const keyDisplay = revealed ? apiKey : "cache_sk_…";

  return (
    <Panel title="Use it anywhere">
      <p className="text-sm text-muted mb-5 max-w-[60ch]">
        Your key is a standard bearer token. Point Cursor, OpenWebUI, a script
        — anything that takes an OpenAI-compatible base URL and key — at the
        proxy. This browser is not required.
      </p>

      <p className="text-2xs text-muted uppercase tracking-label mb-2">
        Base URL (OpenAI-compatible)
      </p>
      <div className="flex flex-wrap items-center gap-3 border border-border rounded-input p-4 mb-4">
        <span className="mono text-sm text-text break-all">{INFERENCE_BASE_URL}</span>
        <SmallButton onClick={() => copyUrl(INFERENCE_BASE_URL)}>
          {urlCopied ? "Copied ✓" : "Copy URL"}
        </SmallButton>
      </div>

      <StatLine
        label="Key"
        value={<span className="mono text-xs break-all">{revealed ? apiKey : masked}</span>}
      />
      <div className="flex flex-wrap gap-2 mt-4 mb-6">
        <SmallButton onClick={() => setRevealed((r) => !r)}>
          {revealed ? "Hide key" : "Reveal key"}
        </SmallButton>
        <SmallButton onClick={() => copyKey(apiKey)}>
          {keyCopied ? "Copied ✓" : "Copy key"}
        </SmallButton>
      </div>

      <Tabs>
        <Tab active={snippet === "curl"} onClick={() => setSnippet("curl")}>
          curl
        </Tab>
        <Tab active={snippet === "python"} onClick={() => setSnippet("python")}>
          OpenAI SDK
        </Tab>
        <Tab active={snippet === "app"} onClick={() => setSnippet("app")}>
          App config
        </Tab>
      </Tabs>
      <pre className="text-2xs text-subtle border border-border rounded-input p-4 overflow-x-auto whitespace-pre mono">
        {snippetFor(snippet, keyDisplay)}
      </pre>
      <div className="flex flex-wrap items-center gap-4 mt-3">
        <SmallButton onClick={() => copySnippet(snippetFor(snippet, apiKey))}>
          {snippetCopied ? "Copied ✓" : "Copy with key"}
        </SmallButton>
        <a
          href="https://docs.venice.ai/api-reference/api-spec"
          target="_blank"
          rel="noreferrer"
          className="text-xs uppercase tracking-label text-muted hover:text-text transition-colors"
        >
          Venice API docs →
        </a>
      </div>
      <p className="text-2xs text-subtle mt-4 leading-[1.6] max-w-[60ch]">
        Same request and response shapes as Venice. v0 serves complete
        responses only — keep streaming off (<span className="mono">stream: false</span>);
        streaming lands in v0.1.
      </p>
    </Panel>
  );
}

function HasKey({
  apiKey,
  balance,
  pct,
  account,
  accountError,
  storedKeyExists,
  smartAccount,
  busy,
  onRefresh,
  onSaveToBrowser,
  onForgetStored,
  onStartRevoke,
}: {
  apiKey: string;
  balance: bigint | undefined;
  pct: number | undefined;
  account: ReturnType<typeof useCacheAccount>["account"];
  accountError: string | undefined;
  storedKeyExists: boolean;
  smartAccount: boolean;
  busy: boolean;
  onRefresh: () => void;
  onSaveToBrowser: () => void;
  onForgetStored: () => void;
  onStartRevoke: () => void;
}) {
  return (
    <>
      <UseAnywherePanel apiKey={apiKey} />

      <Panel title="Today's quota">
        <StatLine
          label="Your quota today"
          value={account ? formatUsd(account.your_quota_today) : "—"}
        />
        <StatLine label="Used today" value={account ? formatUsd(account.your_used_today) : "—"} />
        <StatLine
          label="Remaining"
          value={account ? formatUsd(account.your_remaining_today) : "—"}
        />
        <StatLine label="vDIEM balance" value={formatVDiem(balance, 4)} />
        <StatLine
          label="Share of vault"
          value={
            account
              ? `${account.share_pct.toFixed(2)}%`
              : pct === undefined
                ? "—"
                : `${pct.toFixed(2)}%`
          }
        />
        <StatLine
          label="Vault allowance today"
          value={account ? formatUsd(account.vault_allowance_today) : "—"}
        />
        <StatLine label="Resets" value="00:00 UTC" />
        {accountError ? (
          <p className="text-2xs text-danger mt-3">
            Couldn&apos;t reach the proxy: {accountError}.{" "}
            <button onClick={onRefresh} className="underline hover:text-text">
              Retry
            </button>
          </p>
        ) : null}
        <p className="text-2xs text-subtle mt-4 leading-[1.6] max-w-[60ch]">
          Your quota follows your vDIEM balance. The proxy re-reads it at every
          UTC-midnight snapshot — transfer or redeem your vDIEM and next
          epoch&apos;s quota goes to zero, while the key itself stays valid.
          Deposit more and next epoch&apos;s quota grows the same way.
          Transfers during the day don&apos;t change today&apos;s quota.
        </p>
      </Panel>

      <Panel title="Key management">
        <p className="text-sm text-muted mb-4 max-w-[60ch]">
          Need this key on another machine? Copy it — or just issue a fresh one
          there with one signature. New keys don&apos;t revoke old ones; every
          key you&apos;ve issued stays valid and draws from this same quota, so
          revoke any key you stop using.
        </p>
        <div className="flex flex-wrap gap-2">
          {!smartAccount && !storedKeyExists ? (
            <SmallButton onClick={onSaveToBrowser} disabled={busy}>
              {busy ? "Saving…" : "Save in this browser"}
            </SmallButton>
          ) : null}
          {storedKeyExists ? (
            <SmallButton onClick={onForgetStored}>Forget stored copy</SmallButton>
          ) : null}
          <SmallButton onClick={onStartRevoke} danger>
            Revoke
          </SmallButton>
        </div>
        <p className="text-2xs text-subtle mt-4 leading-[1.6] max-w-[60ch]">
          {storedKeyExists
            ? "An encrypted copy of this key is saved in this browser — unlock it with one signature next visit. "
            : smartAccount
              ? "Smart-account wallet: browser save is unavailable, so this key lives in memory for this session only — re-issue next visit. "
              : "Nothing is saved in this browser — re-issue next visit, or save an encrypted copy. "}
          A key only spends your free quota — it can never touch your deposit.
        </p>
      </Panel>

      <Panel title="Weekly attestation">
        {account ? (
          <>
            <StatLine
              label="Latest published root"
              value={
                account.weekly_root_status.last_published !== null
                  ? `week ${account.weekly_root_status.last_published}`
                  : "none yet"
              }
            />
            <StatLine
              label="Current week"
              value={`week ${account.weekly_root_status.current_week}`}
            />
            <div className="flex flex-wrap gap-4 mt-4 text-xs">
              <a
                href="https://basescan.org/"
                target="_blank"
                rel="noreferrer"
                className="text-muted hover:text-text transition-colors"
              >
                Verify on Basescan ↗
              </a>
              {account.weekly_root_status.ipfs_pointer ? (
                <a
                  href={`https://ipfs.io/ipfs/${account.weekly_root_status.ipfs_pointer.replace(
                    /^ipfs:\/\//,
                    "",
                  )}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted hover:text-text transition-colors"
                >
                  Audit on IPFS ↗
                </a>
              ) : null}
            </div>
          </>
        ) : (
          <p className="text-sm text-subtle">Loading attestation status…</p>
        )}
      </Panel>
    </>
  );
}

function RevokeModal({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Revoke API key"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
    >
      <div className="border border-border-hover rounded-input bg-bg p-6 md:p-8 max-w-[480px] w-full">
        <h2 className="font-display text-2xl tracking-wordmark uppercase mb-2">Revoke this key?</h2>
        <p className="text-sm text-muted mb-6 max-w-[48ch]">
          This key stops working immediately, server-side, and its encrypted
          copy (if any) is forgotten from this browser. Anything configured
          with it will break. Other keys you&apos;ve issued stay valid. You can
          issue a new key any time with one signature.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <Button variant="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={onConfirm}>
            {busy ? "Revoking…" : "Revoke"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function InferenceFooter() {
  return (
    <Section className="text-sm">
      <p className="text-muted">
        How cache. inference works —{" "}
        <Link href="/architecture" className="underline hover:text-text transition-colors">
          read the trust model on the architecture page
        </Link>
        .
      </p>
      <p className="text-2xs text-subtle mt-3 max-w-[64ch]">
        Your key is a bearer token: anyone holding it can spend your quota
        (never your deposit), so treat it like a password. Saving it in this
        browser is optional — it is encrypted at rest, but re-issuing on any
        device is always one signature away. Your quota is your pro-rata share
        of the vault&apos;s daily Venice allowance, re-snapshotted from your
        vDIEM balance at every UTC midnight — the proxy at{" "}
        <span className="mono">{INFERENCE_BASE_URL}</span> meters usage
        against it.
      </p>
    </Section>
  );
}
