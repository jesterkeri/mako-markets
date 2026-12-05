// Codex MATCHER R11 F1. A settlement the node still HOLDS (visible by hash, no receipt, nonce unused) ages past an
// order's expiry, the market's trading close or a pause. Recovery used to run its deadline checks only for a call the
// node did not know, so the pending call was just polled until it mined and reverted at the operator's cost. Now the
// same safe replacement (a zero-value self-transfer at the same nonce, logged first as 'replacement', reserved 0) is
// tried, but neither transaction is believed to have lost until the chain shows a receipt for that nonce.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { decodeMatch } from '../src/encode';
import { STRAND_WAIT_MS } from '../src/settle';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { OP } from './settle-world';
import type { Rig } from './settle-world';
import type { WireProposal } from '../src/encode';

const EXPIRY_S = 2_000_000_000; // directTakerBuy and directMakerSell in order-abi.json
const op = OP.address.toLowerCase() as Hex;

type Setup = { p: WireProposal; later: (r: Rig) => void };

async function pendingThen(setup: (nowS: number) => Setup, then: (ctx: { sql: SqlStorage; r: Rig; run: () => Promise<void>; orig: Hex }) => Promise<void>) {
  await withSettler(async (sql, r, mk) => {
    r.w.onSend = () => ({ pending: true });
    const { p, later } = setup(Math.floor(r.w.nowMs / 1000));
    const s = mk(sql);
    await drive(s, p, 1);
    expect(r.w.sent).toHaveLength(1);
    const orig = r.w.sent[0].hash;
    later(r);
    await then({ sql, r, run: () => s.run(), orig });
  });
}

const replacements = (sql: SqlStorage) => rows<{ hash: Hex; reserved: string; nonce: number; status: string }>(sql, `SELECT hash, reserved, nonce, status FROM send_log WHERE status = 'replacement'`);
const inFlight = (sql: SqlStorage) => rows<{ n: number }>(sql, 'SELECT COUNT(*) AS n FROM in_flight')[0].n;

const cases: [string, (nowS: number) => Setup][] = [
  ['an order has expired', () => ({ p: DIRECT(), later: (r) => (r.w.nowMs = (EXPIRY_S + 5) * 1000) })],
  ['the trading close has passed', (nowS) => ({ p: { ...DIRECT(), tradingClose: String(nowS + 1000) }, later: (r) => (r.w.nowMs += 1_000_000) })],
  ['the exchange is paused', () => ({ p: DIRECT(), later: (r) => (r.w.paused = true) })],
];

describe('Codex R11 F1: a pending settlement past its deadline', () => {
  for (const [name, setup] of cases) {
    it(`${name}: a replacement is logged then broadcast, the marks stay held, nothing is reported`, async () => {
      await pendingThen(setup, async ({ sql, r, run, orig }) => {
        const before = r.w.sent.length;
        await run();
        const rep = replacements(sql);
        expect(rep).toHaveLength(1);
        expect(rep[0].reserved).toBe('0');
        expect(rep[0].nonce).toBe(rows<{ nonce: number }>(sql, 'SELECT nonce FROM in_flight')[0].nonce);
        // broadcast after the log: the node holds the replacement, same sender and nonce, and no match call was re-sent
        expect(r.w.sent).toHaveLength(before + 1);
        const last = r.w.sent[r.w.sent.length - 1];
        expect(last.hash).toBe(rep[0].hash);
        expect(decodeMatch(last.input)).toBeNull();
        expect(last.tx.to?.toLowerCase()).toBe(op);
        expect(last.tx.nonce).toBe(rep[0].nonce);
        // the original is not treated as gone
        expect(inFlight(sql)).toBe(1);
        expect(r.outcomes).toHaveLength(0);
        expect(rows(sql, 'SELECT status FROM send_log WHERE hash = ?', orig)).toEqual([{ status: 'sent' }]);
      });
    });

    it(`${name}: bounded, one replacement per STRAND_WAIT_MS, not one per tick`, async () => {
      await pendingThen(setup, async ({ sql, r, run }) => {
        let broadcasts = 0;
        r.broadcastLog = () => void broadcasts++;
        await run();
        const n = r.w.sent.length;
        const b = broadcasts;
        await run();
        await run();
        expect(r.w.sent).toHaveLength(n);
        expect(inFlight(sql)).toBe(1);
        expect(broadcasts).toBe(b);
        r.w.nowMs += STRAND_WAIT_MS + 1000;
        await run();
        expect(broadcasts).toBe(b + 1); // the same bytes (same hash) are offered once more after the bound
        expect(r.w.sent).toHaveLength(n);
        expect(replacements(sql)).toHaveLength(1);
      });
    });

    it(`${name}: the ORIGINAL mines late: its real result applies (fills), reservation charged`, async () => {
      await pendingThen(setup, async ({ sql, r, run, orig }) => {
        await run();
        r.w.receipts.set(orig, { status: 1, effectiveGasPrice: r.w.baseFeePerGas + r.w.prio });
        r.w.confirmedNonce.set(op, 1n);
        await run();
        expect(inFlight(sql)).toBe(0);
        await run(); // flush
        expect(r.outcomes).toHaveLength(1);
        expect(r.outcomes[0].body.applied?.length).toBe(2);
        expect(rows(sql, 'SELECT status FROM send_log WHERE hash = ?', orig)).toEqual([{ status: 'settled' }]);
        const c = rows<{ charge: string | null }>(sql, 'SELECT charge FROM send_log WHERE hash = ?', orig)[0].charge;
        expect(c).not.toBeNull();
      });
    });

    it(`${name}: the REPLACEMENT mines: the call is stranded and released, reservation kept`, async () => {
      await pendingThen(setup, async ({ sql, r, run, orig }) => {
        await run();
        const rep = replacements(sql)[0];
        r.w.receipts.set(rep.hash, { status: 1, effectiveGasPrice: r.w.baseFeePerGas + r.w.prio });
        r.w.confirmedNonce.set(op, 1n);
        await run(); // nonce passed, no receipt for the original: first sighting
        expect(inFlight(sql)).toBe(1);
        r.w.nowMs += STRAND_WAIT_MS + 1000;
        await run();
        expect(inFlight(sql)).toBe(0);
        await run();
        expect(r.outcomes).toHaveLength(1);
        expect(r.outcomes[0].body.applied).toBeUndefined();
        expect(rows(sql, 'SELECT status, reserved, charge FROM send_log WHERE hash = ?', orig)).toEqual([{ status: 'stranded', reserved: expect.any(String), charge: expect.any(String) }]);
      });
    });
  }

  it('control: a pending call still inside its deadlines is only polled', async () => {
    await pendingThen(
      () => ({ p: DIRECT(), later: (r) => (r.w.nowMs += 30_000) }),
      async ({ sql, r, run }) => {
        const n = r.w.sent.length;
        await run();
        await run();
        expect(r.w.sent).toHaveLength(n);
        expect(replacements(sql)).toHaveLength(0);
        expect(inFlight(sql)).toBe(1);
        expect(r.outcomes).toHaveLength(0);
      },
    );
  });
});
