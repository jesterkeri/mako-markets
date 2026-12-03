// The settler's subrequest budget (adversary R25 on 5c7430a): one alarm may make at most SUBREQUESTS fetches
// (wrangler.toml [limits] subrequests; the 51st throws and leaves `pending` as it was). These pin the worst cases: a
// direct match of 11 Safe parties (MAX_MAKERS + 1), parties lost one rebuild after another, and kept outcomes waiting
// to be reported. Every alarm stays within the limit and the match is settled in its first tick.
import { hashMessage, hashTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { rpc } from '../src/chain';
import { MAX_MAKERS } from '../src/config';
import { type Rec, type WireProposal } from '../src/encode';
import { orderHash } from '../src/order';
import { SETTLE_BEFORE_RECEIPT, SUBREQUESTS } from '../src/settle';
import { FALLBACK_HANDLER_SLOT } from '../src/wallets';
import { CHAIN_ID, EXCHANGE, makeFetch, NOW_MS } from './fake';
import { rows, withSettler } from './settle-helpers';
import { V } from './vectors';

const SH = 1_000_000n;
const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = privateKeyToAccount(V.keys.safeOwnerTaker.privateKey);
const safeAddr = (i: number) => `0x5afe${i.toString(16).padStart(36, '0')}` as Hex;

async function safeRec(i: number, o: Partial<OrderTuple>): Promise<Rec> {
  const maker = safeAddr(i);
  const order: OrderTuple = { salt: BigInt(7000 + i), maker, marketId: 1n, option: 0, isBuy: false, price: 50, size: 10n * SH, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...o };
  const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
  const msg = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: maker }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
  const raw = await OWNER.sign({ hash: hashMessage({ raw: msg }) });
  const signature = `${raw.slice(0, 130)}${(parseInt(raw.slice(130, 132), 16) + 4).toString(16)}` as Hex;
  return { hash, signature, bookedAt: NOW_MS, order: { salt: order.salt.toString(), maker, marketId: '1', option: 0, isBuy: order.isBuy, price: order.price, size: order.size.toString(), expiration: order.expiration.toString(), nonce: '0' } };
}

/// `lost` makers at the end of the list stop being supported Safes after intake; `kept` outcomes for other markets wait
/// in the outbox. Returns the most subrequests any alarm used and what came of the match.
async function run(opts: { lost: number; kept: number; slowReceipt?: boolean }) {
  return withSettler(async (sql, r, mk) => {
    const n = MAX_MAKERS;
    const taker = await safeRec(0, { isBuy: true, price: 60, size: BigInt(n) * 10n * SH });
    const makers = await Promise.all(Array.from({ length: n }, (_, k) => safeRec(k + 1, {})));
    for (let i = 0; i <= n; i++) r.w.addSafe(safeAddr(i), OWNER.address);
    for (let k = n - opts.lost; k < n; k++) r.w.storage.set(`${makers[k].order.maker}:${FALLBACK_HANDLER_SLOT}`, `0x${'0'.repeat(24)}${'33'.repeat(20)}`);
    const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers, fills: makers.map(() => String(10n * SH)), takerFill: String(BigInt(n) * 10n * SH) };

    let used = 0;
    let most = 0;
    let over = false;
    const count = () => {
      if (++used > SUBREQUESTS) {
        over = true;
        throw new Error('Too many subrequests');
      }
      most = Math.max(most, used);
    };
    const net = { fetch: (async (i: RequestInfo | URL, x?: RequestInit) => (count(), makeFetch(r.w)(i, x))) as typeof fetch, now: () => r.w.nowMs, deadlineAt: Number.MAX_SAFE_INTEGER };
    const chain = { net, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: CHAIN_ID };
    r.over.chain = chain;
    r.over.broadcast = async (raw) => {
      const res = await rpc(net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
      if (!res.ok) throw new Error(res.kind);
    };
    r.over.verifyChain = async () => count(); // its first run in production reads the chain id once
    const report = r.deps(sql).report;
    r.over.report = async (m, b) => (count(), report(m, b));

    if (opts.slowReceipt) r.w.onSend = () => ({ pending: true });
    const s = mk(sql);
    expect((await s.submit(p)).accepted).toBe(true);
    if (opts.lost > 0) {
      // spec change (adversary R46): the first sighting of a lost wallet sends the parties back with nothing sent; the
      // market proposes the same match again and the measured tick is the one that drops them and settles
      await s.run();
      expect(r.w.sent).toEqual([]);
      expect(r.outcomes.flatMap((o) => o.body.dropped ?? [])).toEqual([]);
      expect((await s.submit(p)).accepted).toBe(true);
    }
    for (let k = 0; k < opts.kept; k++) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, String(100 + k), JSON.stringify({ release: [] }));
    if (opts.slowReceipt) {
      used = 0;
      await s.run();
      return { r, makers, most, over, inFlight: rows(sql, 'SELECT * FROM in_flight').length, alerts: r.alerts.map((a) => a.code), ticks: [used], sentAfterFirst: r.w.sent.length };
    }
    const ticks: number[] = [];
    for (let t = 0; t < 4 && (rows(sql, 'SELECT * FROM pending').length > 0 || rows(sql, 'SELECT * FROM outbox').length > 0); t++) {
      used = 0;
      await s.run();
      ticks.push(used);
    }
    return { r, makers, most, over, inFlight: 0, ticks, sentAfterFirst: r.w.sent.length, alerts: r.alerts.map((a) => a.code) };
  });
}

describe('the settler stays inside the subrequest limit (adversary R25)', () => {
  it('the bound before receipt polls is what the code spends at most', () => {
    expect(SETTLE_BEFORE_RECEIPT).toBe(4 + 3 * (MAX_MAKERS + 1) + 7);
    expect(SETTLE_BEFORE_RECEIPT + 4).toBeLessThanOrEqual(SUBREQUESTS);
  });

  for (const lost of [0, 1, 4]) {
    it(`11 Safe parties, ${lost} of them lost one rebuild after another: settled in the first tick, never over the limit`, async () => {
      const { r, makers, most, over, ticks, alerts } = await run({ lost, kept: 0 });
      expect(over).toBe(false);
      expect(alerts).not.toContain('settler_rpc');
      expect(most).toBeLessThanOrEqual(SUBREQUESTS);
      expect(r.w.sent).toHaveLength(1);
      expect(ticks).toHaveLength(1);
      const settled = r.outcomes.find((o) => o.marketId === '1' && o.body.applied)!;
      expect(settled.body.applied).toHaveLength(1 + makers.length - lost);
      expect((settled.body.dropped ?? []).map((d: { hash: Hex }) => d.hash)).toEqual(makers.slice(makers.length - lost).map((m) => m.hash));
    });
  }

  it('kept outcomes for other markets wait their turn instead of spending the settlement its subrequests', async () => {
    const { r, most, over, alerts } = await run({ lost: 4, kept: 30 });
    expect(over).toBe(false);
    expect(alerts).not.toContain('settler_rpc');
    expect(most).toBeLessThanOrEqual(SUBREQUESTS);
    expect(r.w.sent).toHaveLength(1);
    expect(r.outcomes.some((o) => o.marketId === '1' && o.body.applied)).toBe(true);
  });

  it('a receipt slow to come: polling stops before the limit and the transaction stays in flight for recovery', async () => {
    const { r, over, inFlight, alerts } = await run({ lost: 0, kept: 0, slowReceipt: true });
    expect(over).toBe(false);
    expect(alerts).not.toContain('settler_rpc');
    expect(r.w.sent).toHaveLength(1);
    expect(inFlight).toBe(1);
  });
});
