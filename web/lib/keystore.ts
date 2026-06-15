/// At-rest encryption for the depositor's inference API key.
///
/// The key NEVER leaves the browser. We store it in localStorage encrypted with
/// an AES-GCM key derived (via HKDF) from a wallet signature over a FIXED domain
/// message. Because the message is fixed, the same wallet reproduces the same
/// encryption key on any later visit — so the depositor signs once per browser
/// session to unlock, and the ciphertext is useless to anyone without the wallet.
///
/// This is at-rest protection, not a secrets vault: treat the API key like a
/// password. If the user clears browser data, the key is gone and they must
/// re-issue.

/// The exact message the wallet signs to derive the local encryption key.
/// MUST stay fixed forever — changing it would orphan every stored key.
export const KEYSTORE_DOMAIN_MESSAGE =
  "cache. inference — unlock the API key stored in this browser.\n\n" +
  "Signing this derives a local encryption key. It costs no gas, sends nothing " +
  "to any server, and only ever decrypts a key you already issued.";

function storageKey(address: string): string {
  return `cache.apikey.${address.toLowerCase()}`;
}

// Wrap the encoded bytes in a fresh Uint8Array so the buffer type is a concrete
// ArrayBuffer (not ArrayBufferLike) — Web Crypto's BufferSource requires that.
function toBytes(s: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(s));
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/// Derive an AES-GCM key from a wallet signature. The signature (hex string) is
/// the secret input material; HKDF stretches it into a 256-bit AES key.
async function deriveAesKey(signature: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    toBytes(signature),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toBytes("cache.inference.keystore.v1"),
      info: toBytes("aes-gcm-256"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/// Encrypt `apiKey` with a key derived from `signature` and persist it under the
/// depositor's address. Stored blob = base64(iv ‖ ciphertext).
export async function saveEncryptedKey(
  address: string,
  apiKey: string,
  signature: string,
): Promise<void> {
  const aesKey = await deriveAesKey(signature);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, toBytes(apiKey)),
  );
  const blob = new Uint8Array(iv.length + ct.length);
  blob.set(iv, 0);
  blob.set(ct, iv.length);
  localStorage.setItem(storageKey(address), bytesToB64(blob));
}

/// Decrypt the stored API key for `address` using `signature`. Returns null if
/// nothing is stored. Throws if the signature can't decrypt (wrong wallet, or
/// corrupted blob).
export async function loadDecryptedKey(
  address: string,
  signature: string,
): Promise<string | null> {
  const stored = localStorage.getItem(storageKey(address));
  if (!stored) return null;
  const blob = b64ToBytes(stored);
  const iv = blob.slice(0, 12);
  const ct = blob.slice(12);
  const aesKey = await deriveAesKey(signature);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
  return new TextDecoder().decode(pt);
}

/// True if an encrypted key is stored locally for this address.
export function hasStoredKey(address: string): boolean {
  if (typeof window === "undefined") return false;
  return localStorage.getItem(storageKey(address)) !== null;
}

/// Forget the stored key for this address (called on revoke / clear).
export function clearStoredKey(address: string): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(storageKey(address));
}
