// Adversary R38 fix, the rest of the path: a logged call whose re-broadcast would now revert is replaced by a zero-value
// transfer at its nonce; once that mines, the next tick strands the logged call (nonce passed, no receipt for its hash)
// and its orders go back. Control: with nothing changed, the same signed bytes go out again.
import { describe, expect, it } from 'vitest';
import { STRAND_WAIT_MS } from '../src/settle';
import { decodeMatch } from '../src/encode';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';

const EXPIRY_S = 2_000_000_000; // directTakerBuy and directMakerSell

async function scenario(expire: boolean) {
  return withSettler(async (sql, r, mk) => {
    let first = true;
    const base = r.deps(sql).broadcast;
    r.over.broadcast = async (raw) => {
      if (first) {
        first = false;
        throw new Error('the node was unreachable');
      }
      return base(raw);
    };
    const s = mk(sql);
    await drive(s, DIRECT(), 1);
    const logged = rows<{ hash: string; nonce: number }>(sql, 'SELECT hash, nonce FROM in_flight')[0];
    if (expire) r.w.nowMs = (EXPIRY_S + 5) * 1000;
    await s.run(); // re-broadcast or replacement
    await s.run(); // recovery after it mined
    r.w.nowMs += STRAND_WAIT_MS; // spec change (adversary R40): a strand waits STRAND_WAIT_MS
    await s.run();
    return { r, sql, logged };
  });
}

describe('R38: the replacement takes the nonce and the logged call is stranded', () => {
  it('expired: one zero-value transfer at the logged nonce, no match call, the orders go back', async () => {
    const { r, logged } = await scenario(true);
    expect(r.w.sent.filter((x) => decodeMatch(x.input) !== null)).toHaveLength(0);
    const noop = r.w.sent.filter((x) => decodeMatch(x.input) === null);
    expect(noop).toHaveLength(1);
    expect(noop[0].tx.nonce).toBe(logged.nonce);
    expect(noop[0].tx.to?.toLowerCase()).toBe(noop[0].from);
    expect(r.alerts.map((a) => a.code)).toEqual(expect.arrayContaining(['rebroadcast_replaced', 'stranded_transaction']));
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0].body.release).toHaveLength(2);
    expect(r.outcomes[0].body.applied ?? []).toEqual([]);
  });
  it('control: nothing changed, the same signed bytes go out again and settle', async () => {
    const { r, logged } = await scenario(false);
    expect(r.w.sent).toHaveLength(1);
    expect(r.w.sent[0].hash).toBe(logged.hash);
    expect(r.alerts.map((a) => a.code)).not.toContain('rebroadcast_replaced');
  });
});
