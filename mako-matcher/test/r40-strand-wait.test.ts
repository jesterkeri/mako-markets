// Adversary R40: the logged nonce passed but the node answering receipts lags. The transaction is not stranded on the
// first sighting; a receipt that shows up within STRAND_WAIT_MS settles it with its fills, and no wait mark is left.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { STRAND_WAIT_MS } from '../src/settle';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import { OP } from './settle-world';

const op = OP.address.toLowerCase() as Hex;

describe('R40: a strand waits for a lagging receipt', () => {
  it('a receipt arriving inside the wait settles the call: fills reported, no strand, no wait mark left', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.onSend = () => ({ pending: true });
      await drive(mk(sql), DIRECT(), 1);
      r.w.confirmedNonce.set(op, 1n); // the nonce shows the call mined; the receipt node is behind
      const s = mk(sql);
      await s.run();
      r.w.nowMs += STRAND_WAIT_MS - 1_000;
      await s.run();
      expect(rows<{ n: number }>(sql, 'SELECT COUNT(*) AS n FROM in_flight')[0].n).toBe(1);
      r.w.receipts.set(r.w.sent[0].hash, { status: 1, effectiveGasPrice: r.w.baseFeePerGas + r.w.prio });
      await s.run();
      expect(rows(sql, 'SELECT status FROM send_log')).toEqual([{ status: 'settled' }]);
      expect(r.alerts.map((a) => a.code)).not.toContain('stranded_transaction');
      expect(r.outcomes.at(-1)!.body.applied).toHaveLength(2);
      expect(rows(sql, `SELECT k FROM meta WHERE k LIKE 'strand_seen:%'`)).toEqual([]);
    });
  });
});
