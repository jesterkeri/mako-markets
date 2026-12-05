// Codex ORDER_SIGNING R3 F1: the inner signer's last connection check ran after the signature was recovered, but the
// outer function then awaited the result and returned it without looking again. A connection change delivered in a
// microtask after that last check (before the outer continuation) set `moved` and was ignored: the signature came back.
// Each case queues the change from the final `current()` read and expects `connection_changed`.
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
const AWAY: Conn = { account: other.address, chainId: 10143 };

/// `change` runs in a microtask queued from the Nth read of the live connection (null: never).
function run(change: ((set: (c: Conn) => void) => void) | null, atRead = 3) {
  setExchangeReleasesForTest([RECORD]);
  let live: Conn = HOME;
  let reads = 0;
  const subs = new Set<() => void>();
  const set = (c: Conn) => {
    live = c;
    for (const s of subs) s();
  };
  const now = Math.floor(Date.now() / 1000);
  const p = signOrderForWallet({
    order: { ...toFields(ORDER.fields), maker: acct.address, expiration: BigInt(now + 3600) },
    chainId: 10143,
    exchange: EXCHANGE,
    account: acct.address,
    readCode: async () => '0x',
    signTypedData: async (req: TypedDataRequest) => acct.signTypedData(req as never) as Promise<Hex>,
    current: () => {
      reads += 1;
      if (change && reads === atRead) queueMicrotask(() => change(set));
      return live;
    },
    watch: (f) => (subs.add(f), () => void subs.delete(f)),
  });
  return { p, subs, reads: () => reads };
}

describe('a connection change after the last inner check voids the request', () => {
  afterEach(() => setExchangeReleasesForTest(null));

  it('control: a stable connection signs; reads 1-3 are the inner checks, read 4 the outer one', async () => {
    const r = run(null);
    await expect(r.p).resolves.toMatch(/^0x[0-9a-f]{130}$/);
    expect(r.reads()).toBe(4);
    expect(r.subs.size).toBe(0);
  });

  it('account A -> B -> A queued from the final check', async () => {
    const r = run((set) => {
      set(AWAY);
      set(HOME);
    });
    await expect(r.p).rejects.toMatchObject({ code: 'connection_changed' });
    expect(r.subs.size).toBe(0);
  });

  it('account A -> B queued from the final check', async () => {
    const r = run((set) => set(AWAY));
    await expect(r.p).rejects.toMatchObject({ code: 'connection_changed' });
    expect(r.subs.size).toBe(0);
  });
});
