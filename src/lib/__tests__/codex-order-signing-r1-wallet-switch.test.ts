// Codex ORDER_SIGNING R1 F2: the connected-wallet signer captured account and chain once, so a disconnect or an
// account or chain switch during the code read or the wallet prompt still handed back the old wallet's signature.
// Each case changes the live connection inside a gated await and expects `connection_changed`, for a wallet prompt
// that succeeds and one that rejects. A control with no change still signs.
import { afterEach, describe, expect, it } from 'vitest';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { setExchangeReleasesForTest } from '../exchange-release-record';
import { signOrderForWallet, type TypedDataRequest } from '../wallet-order-signer';
import { toFields, V } from './fixtures/exchange/vectors';

const EXCHANGE = getAddress(V.domains.testnet.verifyingContract);
const RECORD = {
  chainId: 10143,
  address: EXCHANGE,
  deployBlock: 1,
  deployTx: ('0x' + '11'.repeat(32)) as Hex,
  sourceCommit: 'test',
  runtimeCodeHash: ('0x' + '22'.repeat(32)) as Hex,
};
const ORDER = V.orders.directTakerBuy;
const acct = privateKeyToAccount(V.keys[ORDER.party].privateKey);
const other = privateKeyToAccount((ORDER.party === 'eoaMaker1' ? V.keys.eoaMaker2 : V.keys.eoaMaker1).privateKey);

type Conn = { account: Address | undefined; chainId: number | undefined };
const SWITCHES: Array<[string, Conn]> = [
  ['disconnect', { account: undefined, chainId: undefined }],
  ['account change', { account: other.address, chainId: 10143 }],
  ['chain change', { account: acct.address, chainId: 1 }],
];

function run(at: 'readCode' | 'sign', to: Conn | null, walletRejects = false) {
  setExchangeReleasesForTest([RECORD]);
  let live: Conn = { account: acct.address, chainId: 10143 };
  // A store like wagmi's: setting a new value notifies the subscribers.
  const subs = new Set<() => void>();
  const set = (c: Conn) => {
    live = c;
    for (const s of subs) s();
  };
  const now = Math.floor(Date.now() / 1000);
  return signOrderForWallet({
    order: { ...toFields(ORDER.fields), maker: acct.address, expiration: BigInt(now + 3600) },
    chainId: 10143,
    exchange: EXCHANGE,
    account: acct.address,
    readCode: async () => {
      if (at === 'readCode' && to) set(to);
      return '0x';
    },
    signTypedData: async (req: TypedDataRequest) => {
      if (at === 'sign' && to) set(to);
      if (walletRejects) throw new Error('User rejected the request.');
      return acct.signTypedData(req as never) as Promise<Hex>;
    },
    current: () => live,
    watch: (f: () => void) => {
      subs.add(f);
      return () => subs.delete(f);
    },
  });
}

describe('a connected-wallet signature is never handed back after the connection changed', () => {
  afterEach(() => setExchangeReleasesForTest(null));
  it('control: no change, the order is signed', async () => {
    await expect(run('sign', null)).resolves.toMatch(/^0x[0-9a-f]{130}$/);
  });
  for (const [name, to] of SWITCHES) {
    it(`${name} during the code read`, async () => {
      await expect(run('readCode', to)).rejects.toMatchObject({ code: 'connection_changed' });
    });
    it(`${name} during the wallet prompt, wallet signs`, async () => {
      await expect(run('sign', to)).rejects.toMatchObject({ code: 'connection_changed' });
    });
    it(`${name} during the wallet prompt, wallet rejects`, async () => {
      await expect(run('sign', to, true)).rejects.toMatchObject({ code: 'connection_changed' });
    });
  }
  it('control: the wallet rejects with no change, its own error comes back', async () => {
    await expect(run('sign', null, true)).rejects.toThrow('User rejected the request.');
  });
});
