// Codex ORDER_SIGNING R2 F2: the connected-wallet signer compared account and chain only at its checkpoints, so a
// connection that changed and came back (A -> B -> A, a chain round trip, a brief disconnect) while the code read or the
// wallet prompt was pending looked unchanged at every checkpoint, and A's signature was handed back. Each case does the
// round trip inside the gated await, through a store that notifies its subscribers as wagmi's does, and expects
// `connection_changed`. Controls: a stable connection signs, and the subscription is closed when the call ends.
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
const HOME: Conn = { account: acct.address, chainId: 10143 };
const AWAY: Array<[string, Conn]> = [
  ['account A -> B -> A', { account: other.address, chainId: 10143 }],
  ['chain 10143 -> 1 -> 10143', { account: acct.address, chainId: 1 }],
  ['disconnect and reconnect', { account: undefined, chainId: undefined }],
];

function setup() {
  setExchangeReleasesForTest([RECORD]);
  let live: Conn = HOME;
  const subs = new Set<() => void>();
  const set = (c: Conn) => {
    live = c;
    for (const s of subs) s();
  };
  return { set, subs, current: () => live, watch: (f: () => void) => (subs.add(f), () => void subs.delete(f)) };
}

function run(at: 'readCode' | 'sign', away: Conn | null, walletRejects = false) {
  const s = setup();
  const now = Math.floor(Date.now() / 1000);
  const roundTrip = () => {
    if (!away) return;
    s.set(away);
    s.set(HOME);
  };
  const p = signOrderForWallet({
    order: { ...toFields(ORDER.fields), maker: acct.address, expiration: BigInt(now + 3600) },
    chainId: 10143,
    exchange: EXCHANGE,
    account: acct.address,
    readCode: async () => {
      if (at === 'readCode') roundTrip();
      return '0x';
    },
    signTypedData: async (req: TypedDataRequest) => {
      if (at === 'sign') roundTrip();
      if (walletRejects) throw new Error('User rejected the request.');
      return acct.signTypedData(req as never) as Promise<Hex>;
    },
    current: s.current,
    watch: s.watch,
  });
  return { p, subs: s.subs };
}

describe('a connection that changes and comes back voids the request', () => {
  afterEach(() => setExchangeReleasesForTest(null));

  it('control: a stable connection signs, and the subscription is closed afterwards', async () => {
    const { p, subs } = run('sign', null);
    await expect(p).resolves.toMatch(/^0x[0-9a-f]{130}$/);
    expect(subs.size).toBe(0);
  });

  for (const [name, away] of AWAY) {
    it(`${name} during the code read`, async () => {
      const { p, subs } = run('readCode', away);
      await expect(p).rejects.toMatchObject({ code: 'connection_changed' });
      expect(subs.size).toBe(0);
    });
    it(`${name} during the wallet prompt, wallet signs`, async () => {
      await expect(run('sign', away).p).rejects.toMatchObject({ code: 'connection_changed' });
    });
    it(`${name} during the wallet prompt, wallet rejects`, async () => {
      await expect(run('sign', away, true).p).rejects.toMatchObject({ code: 'connection_changed' });
    });
  }

  it('control: the wallet rejects on a stable connection, its own error comes back', async () => {
    await expect(run('sign', null, true).p).rejects.toThrow('User rejected the request.');
  });
});
