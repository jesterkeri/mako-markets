// Adversary R38. Plan 6.2 "Settle": the revert table says `Expired` is a matcher error ("the expiry ... [is] signed
// and visible to the matcher"), and R31/R32/Codex R10 F3 made the settler re-judge the deadlines with its own clock right
// before it logs and broadcasts. But recovery re-broadcasts a logged transaction long after that check, from the
// stored bytes, without looking at the clock again. A node that missed the first broadcast and comes back later gets a
// call whose orders have expired by the settler's own clock: it mines, reverts `Expired`, and the operator pays the
// whole gas limit (Monad charges the limit) for a revert it could have foreseen.
import { describe, expect, it } from 'vitest';
import { decodeMatch } from '../src/encode';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import type { Rig } from './settle-world';

const EXPIRY_S = 2_000_000_000; // directTakerBuy and directMakerSell in order-abi.json

/// Logs a call whose first broadcast failed, then runs `later` (what changed while the node was away) and one more tick.
async function loggedThenNodeBack(later: (r: Rig) => void) {
  return withSettler(async (sql, r, mk) => {
    let first = true;
    // (main session: the broadcast sends the bytes it is given; it sent the logged bytes whatever it was handed, which no
    // replacement could pass. The assertions are unchanged.)
    r.over.broadcast = async (raw) => {
      if (first) {
        first = false;
        throw new Error('the node was unreachable');
      }
      const { rpc } = await import('../src/chain');
      const chain = r.deps(sql).chain;
      await rpc(chain.net, chain.rpcUrl, 'eth_sendRawTransaction', [raw]);
    };
    const s = mk(sql);
    await drive(s, DIRECT(), 1);
    expect(r.w.sent).toHaveLength(0);
    expect(rows(sql, 'SELECT COUNT(*) AS n FROM in_flight')).toEqual([{ n: 1 }]);
    later(r);
    await s.run();
    return r.w.sent.filter((x) => decodeMatch(x.input) !== null);
  });
}

describe('adversary R38: a re-broadcast of a logged call that is now known to revert', () => {
  it('is not sent once its orders have expired by the settler clock (the node is back minutes later)', async () => {
    const calls = await loggedThenNodeBack((r) => {
      r.w.nowMs = (EXPIRY_S + 5) * 1000;
    });
    expect(calls).toHaveLength(0);
  });

  it('is not sent while the exchange reports paused() (a Paused revert the settler can read before broadcasting)', async () => {
    const calls = await loggedThenNodeBack((r) => {
      r.w.paused = true;
    });
    expect(calls).toHaveLength(0);
  });
});
