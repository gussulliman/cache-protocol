import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { NonceStore, verifySiwe, buildSiweMessage } from '../lib/auth.js';

// Deterministic test wallet (NOT a real funded key — test fixture only).
const PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const account = privateKeyToAccount(PK);

const DOMAIN = 'cache.puttowork.co';
const URI = 'https://cache.puttowork.co';
const CHAIN_ID = 8453;
const NOW = 1_749_200_000_000; // fixed ms

async function signedSetup(opts: {
  domain?: string;
  chainId?: number;
  nonce: string;
  expirationTime?: string;
  issuedAt?: string;
}): Promise<{ message: string; signature: string }> {
  const message = buildSiweMessage({
    address: account.address,
    domain: opts.domain ?? DOMAIN,
    uri: URI,
    chainId: opts.chainId ?? CHAIN_ID,
    nonce: opts.nonce,
    issuedAt: opts.issuedAt ?? new Date(NOW).toISOString(),
    expirationTime: opts.expirationTime ?? new Date(NOW + 5 * 60_000).toISOString(),
  });
  const signature = await account.signMessage({ message });
  return { message, signature };
}

test('NonceStore: issue → valid → consume', () => {
  const ns = new NonceStore(5 * 60_000);
  const n = ns.issue(NOW);
  assert.equal(ns.isValid(n, NOW), true);
  assert.equal(ns.size, 1);
  ns.consume(n);
  assert.equal(ns.isValid(n, NOW), false);
  assert.equal(ns.size, 0);
});

test('NonceStore: expired nonce is invalid and purged', () => {
  const ns = new NonceStore(1000);
  const n = ns.issue(NOW);
  assert.equal(ns.isValid(n, NOW + 1001), false);
  ns.issue(NOW + 2000); // triggers purge of the expired one
  assert.equal(ns.isValid(n, NOW + 2000), false);
});

test('verifySiwe: valid signature succeeds and recovers address', async () => {
  const ns = new NonceStore(5 * 60_000);
  const nonce = ns.issue(NOW);
  const { message, signature } = await signedSetup({ nonce });
  const res = await verifySiwe({
    message,
    signature,
    expectedDomain: DOMAIN,
    expectedChainId: CHAIN_ID,
    nonceStore: ns,
    nowMs: NOW,
  });
  assert.equal(res.success, true);
  assert.equal(res.address?.toLowerCase(), account.address.toLowerCase());
});

test('verifySiwe: nonce is single-use (burned on success)', async () => {
  const ns = new NonceStore(5 * 60_000);
  const nonce = ns.issue(NOW);
  const { message, signature } = await signedSetup({ nonce });
  const first = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(first.success, true);
  const second = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(second.success, false);
  assert.match(second.error ?? '', /nonce/i);
});

test('verifySiwe: wrong signature fails', async () => {
  const ns = new NonceStore(5 * 60_000);
  const nonce = ns.issue(NOW);
  const { message } = await signedSetup({ nonce });
  // Signature for a different message.
  const other = await signedSetup({ nonce: ns.issue(NOW) });
  const res = await verifySiwe({
    message,
    signature: other.signature,
    expectedDomain: DOMAIN,
    expectedChainId: CHAIN_ID,
    nonceStore: ns,
    nowMs: NOW,
  });
  assert.equal(res.success, false);
});

test('verifySiwe: domain mismatch fails before signature check', async () => {
  const ns = new NonceStore(5 * 60_000);
  const nonce = ns.issue(NOW);
  // message built for evil.example but server expects DOMAIN
  const { message, signature } = await signedSetup({ nonce, domain: 'evil.example' });
  const res = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(res.success, false);
  assert.match(res.error ?? '', /domain/i);
});

test('verifySiwe: chainId mismatch fails', async () => {
  const ns = new NonceStore(5 * 60_000);
  const nonce = ns.issue(NOW);
  const { message, signature } = await signedSetup({ nonce, chainId: 1 });
  const res = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(res.success, false);
  assert.match(res.error ?? '', /chainId/i);
});

test('verifySiwe: expired message fails', async () => {
  const ns = new NonceStore(60 * 60_000);
  const nonce = ns.issue(NOW);
  const { message, signature } = await signedSetup({
    nonce,
    issuedAt: new Date(NOW - 10 * 60_000).toISOString(),
    expirationTime: new Date(NOW - 5 * 60_000).toISOString(),
  });
  const res = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(res.success, false);
  assert.match(res.error ?? '', /expired/i);
});

test('verifySiwe: unknown nonce fails', async () => {
  const ns = new NonceStore(5 * 60_000);
  const { message, signature } = await signedSetup({ nonce: 'unissuednonce0000000' });
  const res = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nonceStore: ns, nowMs: NOW });
  assert.equal(res.success, false);
  assert.match(res.error ?? '', /nonce/i);
});

test('verifySiwe: malformed message fails gracefully', async () => {
  const res = await verifySiwe({
    message: 'this is not a SIWE message',
    signature: '0xdeadbeef',
    expectedDomain: DOMAIN,
    expectedChainId: CHAIN_ID,
    nowMs: NOW,
  });
  assert.equal(res.success, false);
  assert.match(res.error ?? '', /malformed/i);
});

test('verifySiwe: works without a nonce store (nonce check skipped)', async () => {
  const { message, signature } = await signedSetup({ nonce: 'anyoldnonce000000000' });
  const res = await verifySiwe({ message, signature, expectedDomain: DOMAIN, expectedChainId: CHAIN_ID, nowMs: NOW });
  assert.equal(res.success, true);
});
