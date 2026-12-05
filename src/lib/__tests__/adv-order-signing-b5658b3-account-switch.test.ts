// Adversary pass on feat/order-signing b5658b3, goal 5 ("the fixes break something that worked: a normal sign-in,
// sign-out, provider refresh or Safe operation signature is refused or cancelled when it should not be").
// registerEmbeddedSigner bumps signInGeneration whenever the address differs from `lastRegistered`, and
// clearEmbeddedSigner never resets `lastRegistered`. So: user A signs out, user B signs in on the same browser, B
// places a first bet before Privy has handed over the wallet (readySigner exists for exactly that wait, 15 s), and the
// bridge then registers B's wallet for the FIRST time in this sign-in. The registration reads as a "signer change",
// bumps the generation, and B's operation, started after the sign-out and waiting for B's own wallet, is cancelled.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { clearEmbeddedSigner, registerEmbeddedSigner, signSafeOpHash } from '../embedded-signer';
import { V } from './fixtures/exchange/vectors';

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {};
  clearEmbeddedSigner();
});
afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  clearEmbeddedSigner();
});

const keys = Object.keys(V.keys);
const A = privateKeyToAccount(V.keys[keys[0]].privateKey);
const B = privateKeyToAccount(V.keys[keys.find((k) => V.keys[k].address.toLowerCase() !== A.address.toLowerCase())!].privateKey);

const providerFor = (acct: typeof A) => ({
  request: async (a: { method: string; params?: unknown[] }): Promise<unknown> =>
    acct.signMessage({ message: { raw: (a.params as Hex[])[0] } }),
});

describe('signing for a second account after a sign-out on the same browser', () => {
  it('control: the first account signs normally', async () => {
    registerEmbeddedSigner(A.address, providerFor(A));
    await expect(signSafeOpHash({ hash: ('0x' + '11'.repeat(32)) as Hex, magicEoa: A.address as Address, validAfter: 0n, validUntil: 0n })).resolves.toMatch(/^0x/);
  });

  it("a Safe operation started after A signed out and before B's wallet is ready is signed once B registers, not cancelled", async () => {
    registerEmbeddedSigner(A.address, providerFor(A));
    clearEmbeddedSigner(); // A signs out
    // B signs in; B's first bet arrives before Privy has the wallet ready.
    const attempt = signSafeOpHash({ hash: ('0x' + '22'.repeat(32)) as Hex, magicEoa: B.address as Address, validAfter: 0n, validUntil: 0n });
    await Promise.resolve();
    registerEmbeddedSigner(B.address, providerFor(B)); // the bridge hands over B's wallet: B's first registration this sign-in
    await expect(attempt).resolves.toMatch(/^0x[0-9a-f]+$/);
  });
});
