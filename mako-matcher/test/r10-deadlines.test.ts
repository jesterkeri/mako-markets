// Codex MATCHER R10 F2: a market pass judged expiry and the trading close with the clock read before its chain and
// refusal reads, and handed off orders that expired or came within the margin during them. Both are judged again, with
// a fresh clock, right before the mark. F3: the settler's last deadline check ran before `await signRaw`, so a slow
// signature let it log and broadcast a call already expired or closed by its own clock. It now checks after signing.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { EXPIRY_MARGIN_S } from '../src/config';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 10_200n;
async function mk(key: string, over: Partial<OrderTuple>): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
  h.settleAccepts = true;
});

/// Ask S rests; bid T arrives and, while its pass awaits the refusal read, the clock moves `stepS` seconds.
async function slowPass(stepS: number, s: Partial<OrderTuple>, closeInS?: number) {
  if (closeInS !== undefined) h.w.markets.set('1', { ...h.w.markets.get('1')!, tradingClose: BigInt(NOW_S + closeInS) });
  const ask = await mk('eoaMaker1', { isBuy: false, price: 50, ...s });
  const bid = await mk('eoaTaker', { isBuy: true, price: 60 });
  for (const o of [ask, bid]) fund(h.w, o.order, 10n ** 9n);
  expect((await h.place(ask)).status).toBe(200); // alone, it rests
  const inner = h.deps.refusalsSince;
  h.deps.refusalsSince = async (since) => {
    const r = await inner(since);
    h.w.nowMs += stepS * 1000;
    return r;
  };
  const r = await h.place(bid);
  h.deps.refusalsSince = inner;
  const marks = await h.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM orders WHERE in_flight > 0`);
  return { r, marks: marks[0].n };
}

describe('Codex R10 F2: the market judges deadlines again right before the mark', () => {
  it('the ask expires during the reads: no hand-off, no marks left', async () => {
    const { marks } = await slowPass(40, { expiration: BigInt(NOW_S + 30) });
    expect(h.settled).toHaveLength(0);
    expect(marks).toBe(0);
  });
  it('the ask comes within the margin during the reads (not yet expired): no hand-off', async () => {
    const { marks } = await slowPass(25, { expiration: BigInt(NOW_S + 30) });
    expect(25 + EXPIRY_MARGIN_S).toBeGreaterThanOrEqual(30);
    expect(h.settled).toHaveLength(0);
    expect(marks).toBe(0);
  });
  it('the trading close comes within the margin during the reads: no hand-off', async () => {
    const { marks } = await slowPass(25, {}, 30);
    expect(h.settled).toHaveLength(0);
    expect(marks).toBe(0);
  });
  it('the trading close passes during the reads: no hand-off', async () => {
    const { marks } = await slowPass(40, {}, 30);
    expect(h.settled).toHaveLength(0);
    expect(marks).toBe(0);
  });
  it('control: a short read keeps both outside the margin, so it is handed off', async () => {
    const { r } = await slowPass(5, { expiration: BigInt(NOW_S + 30) }, 30);
    expect(h.settled).toHaveLength(1);
    expect(r.json).toMatchObject({ handedOff: 1, handoff: 'accepted' });
  });
});

describe('Codex R10 F3: the settler judges deadlines again after signing', () => {
  async function slowSign(stepS: number, close?: (nowS: number) => string, expire = true) {
    return withSettler(async (sql, r, mkS) => {
      const base = r.deps(sql).signRaw;
      r.over.signRaw = async (tx) => {
        r.w.nowMs += stepS * 1000;
        return base(tx);
      };
      const p = DIRECT();
      const nowS = Math.floor(r.w.nowMs / 1000);
      if (expire) for (const rec of [p.taker, ...p.makers]) rec.order.expiration = String(nowS + 30);
      if (close) p.tradingClose = close(nowS);
      await drive(mkS(sql), p, 1);
      return { sent: r.w.sent.length, log: rows(sql, `SELECT * FROM send_log`).length, reserved: rows<{ mon_reserved: string }>(sql, `SELECT mon_reserved FROM counters`), outcomes: r.outcomes };
    });
  }
  it('orders come within the margin while signing: nothing logged, reserved or sent; dropped as expired', async () => {
    const o = await slowSign(25);
    expect([o.sent, o.log]).toEqual([0, 0]);
    expect(o.reserved.every((x) => BigInt(x.mon_reserved) === 0n)).toBe(true);
    expect((o.outcomes[0].body.dropped ?? []).map((d) => d.reason)).toEqual(['expired', 'expired']);
  });
  it('the trading close comes within the margin while signing: nothing logged or sent; none dropped', async () => {
    const o = await slowSign(25, (n) => String(n + 30), false);
    expect([o.sent, o.log]).toEqual([0, 0]);
    expect(o.outcomes[0].body.dropped ?? []).toEqual([]);
  });
  it('control: signing within the margin sends it', async () => {
    const o = await slowSign(5, (n) => String(n + 30));
    expect([o.sent, o.log]).toEqual([1, 1]);
  });
});
