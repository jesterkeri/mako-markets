// Adversary R36: the worst subrequest case the R25 pins do not reach. Some of eleven Safe parties pass the pre-send slot
// check but show code outside the allowlist in the simulation trace, one after another, so the settler traces up to five
// times (the most MAX_REBUILDS allows) with 33 wallet reads, two outcomes reported before it starts, and the day's first
// funder read. One alarm must stay within wrangler.toml's `subrequests = 50` (the 51st throws and leaves `pending` as it was).
import { hashMessage, hashTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { rpc } from '../src/chain';
import { MAX_MAKERS } from '../src/config';
import { type Rec, type WireProposal } from '../src/encode';
import { orderHash } from '../src/order';
import { SUBREQUESTS } from '../src/settle';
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

describe('adversary R36: traced rebuilds stay inside the subrequest limit', () => {
  for (const bad of [1, 4]) {
    it(`11 Safe parties, ${bad} caught by the trace one after another, 30 kept outcomes: one alarm, at most ${SUBREQUESTS}`, async () => {
      await withSettler(async (sql, r, mk) => {
        const n = MAX_MAKERS;
        const taker = await safeRec(0, { isBuy: true, price: 60, size: BigInt(n) * 10n * SH });
        const makers = await Promise.all(Array.from({ length: n }, (_, k) => safeRec(k + 1, {})));
        for (let i = 0; i <= n; i++) r.w.addSafe(safeAddr(i), OWNER.address);
        const badSet = new Set(makers.slice(0, bad).map((m) => m.order.maker));
        r.w.sim = (d) => {
          const party = d ? [d.taker, ...d.makers].find((o) => badSet.has(o.maker)) : undefined;
          return party ? { extraRan: ['0x00000000000000000000000000000000deadbeef'], extraFor: party.maker } : {};
        };
        const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers, fills: makers.map(() => String(10n * SH)), takerFill: String(BigInt(n) * 10n * SH) };

        let used = 0;
        let over = false;
        const count = () => {
          if (++used > SUBREQUESTS) {
            over = true;
            throw new Error('Too many subrequests');
          }
        };
        const net = { fetch: (async (i: RequestInfo | URL, x?: RequestInit) => (count(), makeFetch(r.w)(i, x))) as typeof fetch, now: () => r.w.nowMs, deadlineAt: Number.MAX_SAFE_INTEGER };
        const chain = { net, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: CHAIN_ID };
        r.over.chain = chain;
        r.over.broadcast = async (raw) => {
          const res = await rpc(net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
          if (!res.ok) throw new Error(res.kind);
        };
        r.over.verifyChain = async () => count();
        const report = r.deps(sql).report;
        r.over.report = async (m, b) => (count(), report(m, b));
        for (let k = 0; k < 30; k++) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, String(100 + k), JSON.stringify({ release: [] }));

        // spec change (adversary R46): a party caught by the trace is dropped only on a second sighting. The worst alarm is
        // the one where every bad party was already sighted by an earlier simulation, so their sightings are seeded.
        for (const m of makers.slice(0, bad)) sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${m.hash}:trace_outsider`, String(r.w.nowMs));
        const s = mk(sql);
        expect((await s.submit(p)).accepted).toBe(true);
        used = 0;
        await s.run();
        expect(over).toBe(false);
        // the case really reaches the limit (50 = 2 reports + chain id + 3 reads + 33 wallet + traces + 6 + broadcast)
        if (bad === 4) expect(used).toBe(SUBREQUESTS);
        expect(used).toBeLessThanOrEqual(SUBREQUESTS);
        expect(r.alerts.map((a) => a.code)).not.toContain('settler_rpc');
        expect(rows(sql, 'SELECT * FROM pending')).toHaveLength(0);
        expect(r.w.sent).toHaveLength(1);
      });
    });
  }
});
