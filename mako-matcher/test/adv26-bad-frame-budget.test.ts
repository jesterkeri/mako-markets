// Adversary R26 on 949903f: the settler's subrequest budget when parties are dropped by the SIMULATION (a check frame that ran
// code outside the allowlist), not only by the wallet re-read. Every round of the rebuild loop simulates again
// (debug_traceCall, one subrequest), but SETTLE_BEFORE_RECEIPT counts one trace. Eleven supported Safes (3 reads each),
// four of them dropped one round after another by the trace (five traces), two kept outcomes at the start of the tick
// (the first flush spends its 2), the funder read on the first match of the UTC day: the invocation must stay within
// wrangler.toml's `subrequests = 50` (the 51st fetch throws), or the settler never settles this match (plan 6.1, 6.2).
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
const OUTSIDER: Hex = '0x0ddba11000000000000000000000000000000001';

async function safeRec(i: number, o: Partial<OrderTuple>): Promise<Rec> {
  const maker = safeAddr(i);
  const order: OrderTuple = { salt: BigInt(7000 + i), maker, marketId: 1n, option: 0, isBuy: false, price: 50, size: 10n * SH, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...o };
  const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
  const msg = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: maker }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
  const raw = await OWNER.sign({ hash: hashMessage({ raw: msg }) });
  const signature = `${raw.slice(0, 130)}${(parseInt(raw.slice(130, 132), 16) + 4).toString(16)}` as Hex;
  return { hash, signature, bookedAt: NOW_MS, order: { salt: order.salt.toString(), maker, marketId: '1', option: 0, isBuy: order.isBuy, price: order.price, size: order.size.toString(), expiration: order.expiration.toString(), nonce: '0' } };
}

describe('adversary R26: parties dropped by the simulation cost a trace each, inside the 50-subrequest limit', () => {
  it('11 Safe parties, 4 dropped one round after another by their check frames, 2 kept outcomes: settled in the first tick, never over the limit', async () => {
    await withSettler(async (sql, r, mk) => {
      const n = MAX_MAKERS;
      const taker = await safeRec(0, { isBuy: true, price: 60, size: BigInt(n) * 10n * SH });
      const makers = await Promise.all(Array.from({ length: n }, (_, k) => safeRec(k + 1, {})));
      for (let i = 0; i <= n; i++) r.w.addSafe(safeAddr(i), OWNER.address);
      const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers, fills: makers.map(() => String(10n * SH)), takerFill: String(BigInt(n) * 10n * SH) };
      // each simulation: the first of the first four makers still in the call ran code outside the allowlist
      const bad = new Set(makers.slice(0, 4).map((m) => m.order.maker));
      r.w.sim = (d) => {
        // setup change (Codex R11 F2): a trace that shows no outside code for a party now ends that party's earlier
        // sighting, and this fake shows one bad party per round. Each round therefore re-seeds the sighting of every
        // bad party still in the call, as an earlier real simulation would have left it.
        for (const m of makers.slice(0, 4)) if (d!.makers.some((x) => x.maker.toLowerCase() === m.order.maker)) sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${m.hash}:trace_outsider`, String(r.w.nowMs));
        const first = d!.makers.find((m) => bad.has(m.maker.toLowerCase() as Hex));
        return first ? { extraRan: [OUTSIDER], extraFor: first.maker } : {};
      };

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
      r.over.verifyChain = async () => count();
      const report = r.deps(sql).report;
      r.over.report = async (m, b) => (count(), report(m, b));
      for (let k = 0; k < 2; k++) sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, String(100 + k), JSON.stringify({ release: [] }));

      // spec change (adversary R46): a party caught by the trace is dropped only on a second sighting. The worst alarm is
      // the one where every bad party was already sighted by an earlier simulation, so their sightings are seeded.
      for (const m of makers.slice(0, 4)) sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${m.hash}:trace_outsider`, String(r.w.nowMs));
      const s = mk(sql);
      expect((await s.submit(p)).accepted).toBe(true);
      const ticks: number[] = [];
      for (let t = 0; t < 4 && (rows(sql, 'SELECT * FROM pending').length + rows(sql, 'SELECT * FROM in_flight').length + rows(sql, 'SELECT * FROM outbox').length > 0); t++) {
        used = 0;
        await s.run();
        ticks.push(used);
      }
      console.log(`adv26 bad-frame budget: most ${most} of ${SUBREQUESTS}, ticks ${JSON.stringify(ticks)}, sent ${r.w.sent.length}, alerts ${[...new Set(r.alerts.map((a) => a.code))].join(',')}`);
      expect(over, `an alarm made more than ${SUBREQUESTS} subrequests`).toBe(false);
      expect(r.w.sent).toHaveLength(1);
      expect(r.outcomes.some((o) => o.marketId === '1' && o.body.applied)).toBe(true);
    });
  });
});
