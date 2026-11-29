// Adversary R32: R31 made the settler drop a party with EXPIRY_MARGIN_S or less left, but it judges that once, at the
// start of the build. A full set (11 Safe parties) then costs about 42 sequential node reads before it signs. At 300 ms
// a read that is 12.6 s, longer than the margin, so the settler signs and broadcasts a call whose orders expired by
// its own clock while it was reading. The contract reverts Expired, Monad charges the gas limit, and the revert is
// counted against nobody (plan 6.2 table: "Expired ... a matcher error"). The plan's win list names this: "a reverted
// settlement that the settler could have foreseen from ... its own clock".
import { hashMessage, hashTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { rpc } from '../src/chain';
import { MAX_MAKERS } from '../src/config';
import { type Rec, type WireProposal } from '../src/encode';
import { orderHash } from '../src/order';
import { CHAIN_ID, EXCHANGE, makeFetch, NOW_MS } from './fake';
import { withSettler } from './settle-helpers';
import { V } from './vectors';

const SH = 1_000_000n;
const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = privateKeyToAccount(V.keys.safeOwnerTaker.privateKey);
const safeAddr = (i: number) => `0x5afe${i.toString(16).padStart(36, '0')}` as Hex;

async function safeRec(i: number, o: Partial<OrderTuple>): Promise<Rec> {
  const maker = safeAddr(i);
  const order: OrderTuple = { salt: BigInt(32_000 + i), maker, marketId: 1n, option: 0, isBuy: false, price: 50, size: 10n * SH, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...o };
  const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
  const msg = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: maker }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
  const raw = await OWNER.sign({ hash: hashMessage({ raw: msg }) });
  const signature = `${raw.slice(0, 130)}${(parseInt(raw.slice(130, 132), 16) + 4).toString(16)}` as Hex;
  return { hash, signature, bookedAt: NOW_MS, order: { salt: order.salt.toString(), maker, marketId: '1', option: 0, isBuy: order.isBuy, price: order.price, size: order.size.toString(), expiration: order.expiration.toString(), nonce: '0' } };
}

async function scenario(latencyMs: number) {
  return withSettler(async (sql, r, mk) => {
    const n = MAX_MAKERS;
    // every party expires 11 s after the settler starts: more than the 10 s margin, so the first check passes
    const expiration = BigInt(NOW_S + 11);
    const taker = await safeRec(0, { isBuy: true, price: 60, size: BigInt(n) * 10n * SH, expiration });
    const makers = await Promise.all(Array.from({ length: n }, (_, k) => safeRec(k + 1, { expiration })));
    for (let i = 0; i <= n; i++) r.w.addSafe(safeAddr(i), OWNER.address);
    const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers, fills: makers.map(() => String(10n * SH)), takerFill: String(BigInt(n) * 10n * SH) };

    const slow = makeFetch(r.w);
    const net = {
      fetch: (async (i: RequestInfo | URL, x?: RequestInit) => {
        r.w.nowMs += latencyMs; // each node read takes this long
        return slow(i, x);
      }) as typeof fetch,
      now: () => r.w.nowMs,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    const chain = { net, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: CHAIN_ID };
    r.over.chain = chain;
    const sentAt: number[] = [];
    r.over.broadcast = async (raw) => {
      sentAt.push(r.w.nowMs);
      const res = await rpc(net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
      if (!res.ok) throw new Error(res.kind);
    };
    const s = mk(sql);
    expect((await s.submit(p)).accepted).toBe(true);
    await s.run();
    return { sentAt, expiryMs: Number(expiration) * 1000 };
  });
}

describe('adversary R32: the settler does not broadcast a call whose orders expired while it was reading', () => {
  it('control: instant reads, the call is sent well before the expiry', async () => {
    const { sentAt, expiryMs } = await scenario(0);
    expect(sentAt).toHaveLength(1);
    expect(sentAt[0]).toBeLessThan(expiryMs);
  });

  it('300 ms per read: nothing is broadcast at or after the orders\' expiry', async () => {
    const { sentAt, expiryMs } = await scenario(300);
    expect(sentAt.filter((t) => t >= expiryMs)).toEqual([]);
  });
});
