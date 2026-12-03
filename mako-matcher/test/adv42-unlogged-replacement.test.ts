// Adversary R42. Plan 6.3 "The send log": "The settler writes each transaction to its Durable Object storage before it
// broadcasts it: hash, sender, nonce, gas limit and maximum fee per gas." The reconciliation (operations track) relies on
// it: "every nonce the key used must belong to a transaction in the settler's send log ... Any transaction the log does
// not hold ... raises a 'possible key theft' alert ... The helper reads the chain at R first and the send log after, so
// every transaction mined by R was written to the log before it was broadcast."
//
// R38 made recovery replace a logged call that would now revert with a zero-value transfer to the sender at the same
// nonce, signed with the operator key and broadcast. That transfer is not written to send_log first (only the call it
// replaces is), so once it mines, the key has used a nonce for a transaction the log does not hold.
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';

const EXPIRY_S = 2_000_000_000; // directTakerBuy and directMakerSell in order-abi.json

describe('adversary R42: every transaction the settler broadcasts is in send_log before it is broadcast', () => {
  it('the zero-value replacement of a logged call that would now revert is logged first', async () => {
    const seen = await withSettler(async (sql, r, mk) => {
      const seen: { hash: string; logged: string[] }[] = [];
      const base = r.deps(sql).broadcast;
      let first = true;
      r.over.broadcast = async (raw) => {
        seen.push({ hash: keccak256(raw), logged: rows<{ hash: string }>(sql, 'SELECT hash FROM send_log').map((x) => x.hash) });
        if (first) {
          first = false;
          throw new Error('the node was unreachable');
        }
        return base(raw);
      };
      const s = mk(sql);
      await drive(s, DIRECT(), 1); // logged, first broadcast lost
      r.w.nowMs = (EXPIRY_S + 5) * 1000; // the node is back after the orders expired by the settler's own clock
      await s.run(); // recovery: replaces the call at its nonce with a zero-value transfer
      return seen;
    });
    // the first broadcast is the logged call; whatever else goes out (the replacement) must be logged before it goes
    expect(seen.length).toBeGreaterThanOrEqual(1);
    for (const b of seen) expect(b.logged).toContain(b.hash);
  });
});
