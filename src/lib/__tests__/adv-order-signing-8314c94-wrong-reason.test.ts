// Adversary pass on feat/order-signing 8314c94, goal 4: a refusal that names the wrong reason.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';

import { setExchangeReleasesForTest } from '../exchange-release-record';
import { signOrderForWallet } from '../wallet-order-signer';
import { V, toFields } from './fixtures/exchange/vectors';

const EXCHANGE = V.domains.testnet.verifyingContract as Address;
const RECORD = {
  chainId: 10143,
  address: EXCHANGE,
  deployBlock: 1,
  deployTx: ('0x' + '11'.repeat(32)) as Hex,
  sourceCommit: 'test',
  runtimeCodeHash: ('0x' + '22'.repeat(32)) as Hex,
};

beforeEach(() => {
  const real = Date.now;
  Date.now = () => (2_000_000_000 - 3600) * 1000;
  (globalThis as { __adv_restore?: () => void }).__adv_restore = () => {
    Date.now = real;
  };
  setExchangeReleasesForTest([RECORD]);
});
afterEach(() => {
  (globalThis as { __adv_restore?: () => void }).__adv_restore?.();
  setExchangeReleasesForTest(null);
});

describe('a wallet that is not connected is told so, not told to switch network', () => {
  it('wagmi reports chainId and address as undefined when disconnected: the refusal is not_connected', async () => {
    const order = toFields(V.orders.directTakerBuy.fields);
    let signed = 0;
    const attempt = signOrderForWallet({
      order,
      chainId: undefined,
      exchange: EXCHANGE,
      account: undefined,
      readCode: async () => '0x',
      signTypedData: async () => {
        signed++;
        return '0x' as Hex;
      },
      current: () => ({ account: undefined, chainId: undefined }),
      watch: () => () => {}, // a connection that never changes
    });
    await expect(attempt).rejects.toMatchObject({ code: 'not_connected' });
    expect(signed).toBe(0);
  });
});
