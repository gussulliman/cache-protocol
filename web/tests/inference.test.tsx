import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { InferenceClient } from "@/app/inference/InferenceClient";
import type { AccountResponse } from "@/lib/inference";

/// Smoke tests for the /inference depositor flow. We mock the wallet (wagmi),
/// the on-chain + proxy hooks, the proxy client, and the keystore so each test
/// pins one node of the state machine: disconnected → connected → setup →
/// has_key → revoking. No network, no chain, no real crypto.

const m = vi.hoisted(() => ({
  useAccount: vi.fn(),
  signMessageAsync: vi.fn(),
  useVDiemShare: vi.fn(),
  useCacheAccount: vi.fn(),
  useIsSmartAccount: vi.fn(),
  fetchNonce: vi.fn(),
  postSetup: vi.fn(),
  postRevoke: vi.fn(),
  hasStoredKey: vi.fn(),
  saveEncryptedKey: vi.fn(),
  loadDecryptedKey: vi.fn(),
  clearStoredKey: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: m.useAccount,
  useSignMessage: () => ({ signMessageAsync: m.signMessageAsync }),
}));

vi.mock("@rainbow-me/rainbowkit", () => ({
  ConnectButton: () => null,
}));

vi.mock("@/lib/hooks", () => ({
  useVDiemShare: m.useVDiemShare,
  useCacheAccount: m.useCacheAccount,
  useIsSmartAccount: m.useIsSmartAccount,
}));

vi.mock("@/lib/inference", () => ({
  INFERENCE_BASE_URL: "http://localhost:3000/v1",
  SIWE_STATEMENT: "I authorize cache. to issue an API key.",
  buildSiweMessage: vi.fn(() => "siwe-message-preview"),
  fetchNonce: m.fetchNonce,
  postSetup: m.postSetup,
  postRevoke: m.postRevoke,
}));

vi.mock("@/lib/keystore", () => ({
  KEYSTORE_DOMAIN_MESSAGE: "unlock-message",
  hasStoredKey: m.hasStoredKey,
  saveEncryptedKey: m.saveEncryptedKey,
  loadDecryptedKey: m.loadDecryptedKey,
  clearStoredKey: m.clearStoredKey,
}));

const ADDRESS = "0x1111111111111111111111111111111111111111" as const;

const ACCOUNT: AccountResponse = {
  depositor: ADDRESS,
  vdiem_balance: "10.5",
  share_pct: 21,
  epoch_id: 20977,
  epoch_start: "2026-06-07T00:00:00.000Z",
  vault_allowance_today: 50,
  your_quota_today: 10.5,
  your_used_today: 3.2,
  your_remaining_today: 7.3,
  weekly_root_status: { current_week: 2806, last_published: 2805, ipfs_pointer: "ipfs://cid" },
};

function connected() {
  m.useAccount.mockReturnValue({ address: ADDRESS, isConnected: true });
}
function disconnected() {
  m.useAccount.mockReturnValue({ address: undefined, isConnected: false });
}

beforeEach(() => {
  vi.clearAllMocks();
  disconnected();
  m.useVDiemShare.mockReturnValue({
    balance: 10_500_000_000_000_000_000_000_000n, // 10.5 vDIEM (24 dp)
    totalSupply: 50_000_000_000_000_000_000_000_000n,
    fraction: 0.21,
    pct: 21,
    isLoading: false,
  });
  m.useCacheAccount.mockReturnValue({
    account: undefined,
    isLoading: false,
    error: undefined,
    refresh: vi.fn(),
  });
  m.hasStoredKey.mockReturnValue(false);
  m.useIsSmartAccount.mockReturnValue(false); // EOA by default
});

describe("InferenceClient state machine", () => {
  it("renders the disconnected state when no wallet is connected", () => {
    render(<InferenceClient />);
    expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "disconnected");
    expect(screen.getByText(/Connect the wallet/i)).toBeInTheDocument();
  });

  it("renders connected_no_key with vDIEM share and an issue CTA", () => {
    connected();
    render(<InferenceClient />);
    expect(screen.getByTestId("inference-client")).toHaveAttribute(
      "data-status",
      "connected_no_key",
    );
    expect(screen.getByText("21.00%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Issue API key/i })).toBeInTheDocument();
  });

  it("offers Unlock as a secondary option when an encrypted key exists in this browser", () => {
    connected();
    m.hasStoredKey.mockReturnValue(true);
    render(<InferenceClient />);
    // Re-issue stays the primary CTA; unlock is the optional convenience.
    expect(screen.getByRole("button", { name: /Issue API key/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Unlock stored key/i })).toBeInTheDocument();
  });

  it("runs the SIWE setup flow and shows the key once in a modal", async () => {
    connected();
    m.fetchNonce.mockResolvedValue({ nonce: "abc", ttlSeconds: 300 });
    m.signMessageAsync.mockResolvedValue("0xsignature");
    m.postSetup.mockResolvedValue({
      apiKey: "cache_sk_TESTKEY123",
      depositorAddress: ADDRESS,
      currentQuota: { epoch_id: 20977, vdiem_balance_wei: "10500000000000000000", quota_usd: 10.5 },
      message: "shown once",
    });

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));

    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "setup_success"),
    );
    expect(screen.getByRole("dialog", { name: /Your new API key/i })).toBeInTheDocument();
    expect(screen.getByText("cache_sk_TESTKEY123")).toBeInTheDocument();
    expect(m.postSetup).toHaveBeenCalledWith("siwe-message-preview", "0xsignature");
  });

  it("surfaces a setup error and returns to connected_no_key", async () => {
    connected();
    m.fetchNonce.mockRejectedValue(new Error("proxy unreachable"));
    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/proxy unreachable/i));
    expect(screen.getByTestId("inference-client")).toHaveAttribute(
      "data-status",
      "connected_no_key",
    );
  });

  it("Continue to dashboard does NOT persist — re-issue is the happy path", async () => {
    connected();
    m.fetchNonce.mockResolvedValue({ nonce: "abc", ttlSeconds: 300 });
    m.signMessageAsync.mockResolvedValue("0xsignature");
    m.postSetup.mockResolvedValue({
      apiKey: "cache_sk_TESTKEY123",
      depositorAddress: ADDRESS,
      currentQuota: { epoch_id: 20977, vdiem_balance_wei: "0", quota_usd: 10.5 },
      message: "shown once",
    });
    m.useCacheAccount.mockReturnValue({
      account: ACCOUNT,
      isLoading: false,
      error: undefined,
      refresh: vi.fn(),
    });

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));
    await screen.findByRole("dialog", { name: /Your new API key/i });

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Continue to dashboard/i }));

    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "has_key"),
    );
    // The default path writes nothing and asks for no second signature.
    expect(m.saveEncryptedKey).not.toHaveBeenCalled();
    expect(m.signMessageAsync).toHaveBeenCalledTimes(1);
    // Quota numbers from GET /v1/account are rendered.
    expect(screen.getByText("$10.50")).toBeInTheDocument();
    expect(screen.getByText("$7.30")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reveal key/i })).toBeInTheDocument();
    // Portability leads: the base URL is shown, and the quota copy states that
    // it follows the vDIEM balance across epoch snapshots.
    expect(screen.getAllByText("http://localhost:3000/v1").length).toBeGreaterThan(0);
    expect(screen.getByText(/quota follows your vDIEM balance/i)).toBeInTheDocument();
  });

  it("Save in this browser is opt-in and persists behind one extra signature", async () => {
    connected();
    m.fetchNonce.mockResolvedValue({ nonce: "abc", ttlSeconds: 300 });
    m.signMessageAsync.mockResolvedValue("0xsignature");
    m.postSetup.mockResolvedValue({
      apiKey: "cache_sk_TESTKEY123",
      depositorAddress: ADDRESS,
      currentQuota: { epoch_id: 20977, vdiem_balance_wei: "0", quota_usd: 10.5 },
      message: "shown once",
    });
    m.saveEncryptedKey.mockResolvedValue(undefined);
    m.useCacheAccount.mockReturnValue({
      account: ACCOUNT,
      isLoading: false,
      error: undefined,
      refresh: vi.fn(),
    });

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));
    await screen.findByRole("dialog", { name: /Your new API key/i });

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Save in this browser/i }));

    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "has_key"),
    );
    expect(m.saveEncryptedKey).toHaveBeenCalledWith(ADDRESS, "cache_sk_TESTKEY123", "0xsignature");
    // SIWE issuance + keystore derivation.
    expect(m.signMessageAsync).toHaveBeenCalledTimes(2);
  });

  it("smart account: browser save is not offered (key is session-only)", async () => {
    connected();
    m.useIsSmartAccount.mockReturnValue(true);
    m.fetchNonce.mockResolvedValue({ nonce: "abc", ttlSeconds: 300 });
    m.signMessageAsync.mockResolvedValue("0xsignature");
    m.postSetup.mockResolvedValue({
      apiKey: "cache_sk_TESTKEY123",
      depositorAddress: ADDRESS,
      currentQuota: { epoch_id: 20977, vdiem_balance_wei: "0", quota_usd: 10.5 },
      message: "shown once",
    });
    m.useCacheAccount.mockReturnValue({
      account: ACCOUNT,
      isLoading: false,
      error: undefined,
      refresh: vi.fn(),
    });

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));
    await screen.findByRole("dialog", { name: /Your new API key/i });
    // No save button; the modal names the cause instead.
    expect(screen.queryByRole("button", { name: /Save in this browser/i })).toBeNull();
    expect(screen.getByText(/browser save is unavailable/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Continue to dashboard/i }));

    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "has_key"),
    );
    // No keystore write, no second signature (the one call was the SIWE setup).
    expect(m.saveEncryptedKey).not.toHaveBeenCalled();
    expect(m.signMessageAsync).toHaveBeenCalledTimes(1);
  });

  it("smart account: failed unlock of a stale stored key names the cause", async () => {
    connected();
    m.useIsSmartAccount.mockReturnValue(true);
    m.hasStoredKey.mockReturnValue(true); // stored back when the wallet was an EOA
    m.signMessageAsync.mockResolvedValue("0xdifferent-every-time");
    m.loadDecryptedKey.mockRejectedValue(new Error("OperationError"));

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Unlock stored key/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/smart account/i),
    );
    expect(screen.getByTestId("inference-client")).toHaveAttribute(
      "data-status",
      "connected_no_key",
    );
  });

  it("opens the revoke confirmation modal and revokes the key", async () => {
    connected();
    m.fetchNonce.mockResolvedValue({ nonce: "abc", ttlSeconds: 300 });
    m.signMessageAsync.mockResolvedValue("0xsignature");
    m.postSetup.mockResolvedValue({
      apiKey: "cache_sk_TESTKEY123",
      depositorAddress: ADDRESS,
      currentQuota: { epoch_id: 20977, vdiem_balance_wei: "0", quota_usd: 10.5 },
      message: "shown once",
    });
    m.saveEncryptedKey.mockResolvedValue(undefined);
    m.postRevoke.mockResolvedValue(undefined);
    m.useCacheAccount.mockReturnValue({
      account: ACCOUNT,
      isLoading: false,
      error: undefined,
      refresh: vi.fn(),
    });

    render(<InferenceClient />);
    fireEvent.click(screen.getByRole("button", { name: /Issue API key/i }));
    await screen.findByRole("dialog", { name: /Your new API key/i });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Continue to dashboard/i }));
    await screen.findByRole("button", { name: /Reveal key/i });

    fireEvent.click(screen.getByRole("button", { name: /Revoke/i }));
    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute("data-status", "revoking"),
    );
    expect(screen.getByRole("dialog", { name: /Revoke API key/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Revoke$/i }));
    await waitFor(() =>
      expect(screen.getByTestId("inference-client")).toHaveAttribute(
        "data-status",
        "connected_no_key",
      ),
    );
    expect(m.postRevoke).toHaveBeenCalledWith("cache_sk_TESTKEY123");
    expect(m.clearStoredKey).toHaveBeenCalledWith(ADDRESS);
  });
});
