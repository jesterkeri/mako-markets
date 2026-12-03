// Adversary R25 on 5c7430a: the settler's subrequest budget. wrangler.toml declares `subrequests = 50` for one
// invocation (the 51st fetch throws in production), and the settler's alarm is one invocation. processPending re-reads
// every contract party's code and two storage slots (3 reads each) in EVERY rebuild round, and it keeps nothing between
// ticks: a throw leaves the proposal in `pending` untouched and the next tick starts from round 0 again. A direct match
// whose parties are many supported Safes, one of which no longer is, needs 3 x N reads in round 0 plus 3 x (N - 1) in
// round 1 plus about 14 fixed reads, so for N >= 7 every tick dies at the same read: the settler never sends, never
// reports, and answers `busy` to every market for good (plan 6.1 "one settler ... keeps one transaction in flight",
// 6.2 "the match is rebuilt without it").
//
// The Safes are real in the fake chain's sense: the real proxy code, singleton and handler slots (World.addSafe) and
// Safe-form signatures made by the vectors' own Safe owner key over the real order hash, checked below with the
// fake's model of the contract's checker.
import { hashMessage, hashTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import type { OrderTuple } from '../src/abi';
import { encodeCall } from '../src/abi';
import { orderHash } from '../src/order';
import { toTuple, type Rec, type WireProposal } from '../src/encode';
import { rpc } from '../src/chain';
import { FALLBACK_HANDLER_SLOT } from '../src/wallets';
import { CHAIN_ID, EXCHANGE, makeFetch, NOW_MS } from './fake';
import { rows, withSettler } from './settle-helpers';
import { V } from './vectors';

const SH = 1_000_000n;
const NOW_S = Math.floor(NOW_MS / 1000);
const OWNER = privateKeyToAccount(V.keys.safeOwnerTaker.privateKey);
const safeAddr = (i: number) => `0x5afe${i.toString(16).padStart(36, '0')}` as Hex;

/// A Safe-form order: the owner signs the SafeMessage hash of the real order hash, with v + 4 (plan 4.2).
async function safeRec(i: number, o: Partial<OrderTuple>): Promise<Rec> {
  const maker = safeAddr(i);
  const order: OrderTuple = { salt: BigInt(9000 + i), maker, marketId: 1n, option: 0, isBuy: false, price: 50, size: 10n * SH, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...o };
  const hash = orderHash(order, { chainId: CHAIN_ID, exchange: EXCHANGE });
  const msg = hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: maker }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: hash } });
  const raw = await OWNER.sign({ hash: hashMessage({ raw: msg }) });
  const v = parseInt(raw.slice(130, 132), 16) + 4;
  const signature = `${raw.slice(0, 130)}${v.toString(16)}` as Hex;
  return {
    hash,
    signature,
    bookedAt: NOW_MS,
    order: { salt: order.salt.toString(), maker, marketId: '1', option: order.option, isBuy: order.isBuy, price: order.price, size: order.size.toString(), expiration: order.expiration.toString(), nonce: '0' },
  };
}

async function scenario(limit: number) {
  return withSettler(async (sql, r, mk) => {
      const N = 8; // taker + 7 makers
      const taker = await safeRec(0, { isBuy: true, price: 60, size: 70n * SH });
      const makers = await Promise.all(Array.from({ length: N - 1 }, (_, k) => safeRec(k + 1, { isBuy: false, price: 50 })));
      for (let i = 0; i < N; i++) r.w.addSafe(safeAddr(i), OWNER.address);
      // the fixtures are real: the fake's model of the contract's checker accepts every signature
      const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers, fills: makers.map(() => String(10n * SH)), takerFill: String(70n * SH) };
      // the last maker changes its Safe's fallback handler after intake (a Safe owner's own transaction)
      r.w.storage.set(`${makers[N - 2].order.maker}:${FALLBACK_HANDLER_SLOT}`, `0x${'0'.repeat(24)}${'33'.repeat(20)}`);

      // what Workers does: every fetch of one invocation (the node reads, the broadcast, the report) counts; the 51st throws
      let used = 0;
      const counted = (inner: typeof fetch) =>
        (async (i: RequestInfo | URL, x?: RequestInit) => {
          if (++used > limit) throw new Error('Too many subrequests');
          return inner(i, x);
        }) as typeof fetch;
      const net = { fetch: counted(makeFetch(r.w)), now: () => r.w.nowMs, deadlineAt: Number.MAX_SAFE_INTEGER };
      const chain = { net, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: CHAIN_ID };
      r.over.chain = chain;
      r.over.broadcast = async (raw) => {
        const res = await rpc(net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
        if (!res.ok) throw new Error(res.kind);
      };
      const origReport = r.deps(sql).report;
      r.over.report = async (m, b) => {
        if (++used > limit) throw new Error('Too many subrequests');
        return origReport(m, b);
      };

      const s = mk(sql);
      used = 0;
      expect((await s.submit(p)).accepted).toBe(true);
      let ticks = 0;
      const sigOk = await Promise.all([taker, ...makers].map(async (x) => (await rpc({ ...net, fetch: makeFetch(r.w) }, chain.rpcUrl, 'eth_call', [{ to: EXCHANGE, data: encodeCall('isValidOrderSignature', [toTuple(x.order), x.signature]) }, 'latest'])) as { ok: boolean; result?: string }));
      const signaturesValid = sigOk.every((x) => x.ok && x.result === `0x${'0'.repeat(63)}1`);
      // spec change (adversary R46): the first sighting of a lost wallet sends the parties back; the market proposes the
      // same match again (resubmitted here), and the second sighting drops it
      const learned = () => r.outcomes.some((o) => (o.body.dropped ?? []).length > 0 || o.body.applied);
      for (; ticks < 6 && !learned(); ticks++) {
        if (rows(sql, 'SELECT * FROM pending').length === 0 && rows(sql, 'SELECT * FROM in_flight').length === 0) await s.submit(p);
        used = 0;
        await s.run();
      }
      const alerts = [...new Set(r.alerts.map((a) => a.code))].join(',');
      console.log(`limit ${limit}: ticks ${ticks}, sent ${r.w.sent.length}, outcomes ${r.outcomes.length}, pending ${rows(sql, 'SELECT * FROM pending').length}, alerts ${alerts}`);
      return { r, p, ticks, signaturesValid, pending: rows(sql, 'SELECT * FROM pending').length };
    });
}

describe('the settler stays inside the invocation subrequest limit while it rebuilds a match', () => {
  it('control: with no subrequest limit the same match is rebuilt without the lost Safe and settled', async () => {
    const { r, p, signaturesValid, pending } = await scenario(100_000);
    expect(signaturesValid).toBe(true);
    expect(r.w.sent).toHaveLength(1);
    expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: p.makers[6].hash, reason: 'unsupported_wallet' }]);
    expect(pending).toBe(0);
  });

  it('a direct match of 8 supported Safes, one of which lost its support, is settled within a few ticks of 50 subrequests', async () => {
    const limit = Number(/^subrequests\s*=\s*(\d+)/m.exec((await import('../wrangler.toml?raw')).default)?.[1]);
    expect(limit).toBe(50);
    const { r, pending } = await scenario(limit);
    expect(r.outcomes.some((o) => (o.body.dropped ?? []).length > 0 || o.body.applied), 'the settler reported on the match within 6 ticks (it is not wedged on the same read)').toBe(true);
    expect(pending).toBe(0);
  });
});
