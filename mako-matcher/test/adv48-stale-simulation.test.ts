// Adversary R48. Plan 6.2 "Settle": the settler works "one match at a time and only after the previous transaction's
// receipt, so each simulation sees the state its transaction will meet". The settler reads the receipt from one node and
// then runs debug_traceCall and eth_estimateGas against `latest`, with nothing tying that read to the receipt's block.
// With a load-balanced provider (the premise of R40 to R47) the simulation can be answered by a node that is still one
// block behind the receipt it just saw.
//
// The case: one wallet backs orders in two markets with the same cash (plan 6.2 step 3: cash is shared by all markets
// and the over-commitment is allowed, "the settler finds a shortfall in simulation and drops the order without counting
// it against the maker"). Match 1 spends the cash and mines in block B. Match 2 is simulated by a node at B - 1, where
// the cash is still there, so the simulation is clean; the sent transaction reverts InsufficientCash. The operator pays
// the whole gas limit (Monad charges the limit) for a revert the previous receipt had already made foreseeable, and
// the failure is COUNTED against the maker (N = 3 refuses the account for the day), which the plan reserves for
// failures that cost gas and which an up-to-date simulation would have found for free.
//
// The fake node: the receipt (block B) is answered by an up-to-date node; a call pinned to a block the lagging node does
// not have is refused ("header not found"), a call at `latest` is answered from the lagging node's state (B - 1).
// So the only way not to be fooled is to ask for a block at or after the receipt's and to hold when the node has none.
import { describe, expect, it } from 'vitest';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import type { SettleWorld } from './settle-world';

const P = DIRECT();
const TAKER = P.taker.hash;

function lagTrace(w: SettleWorld, lagging: { on: boolean; head: bigint }) {
  const orig = w.hooks!;
  const tags: unknown[] = [];
  w.hooks = async (method, params) => {
    if (lagging.on && (method === 'debug_traceCall' || method === 'eth_estimateGas')) {
      const tag = params[1];
      tags.push(tag);
      // a block the lagging node has not reached
      if (typeof tag === 'string' && /^0x[0-9a-f]+$/i.test(tag) && BigInt(tag) > lagging.head) return { error: { code: -32000, message: 'header not found' } };
    }
    return orig(method, params);
  };
  return tags;
}

async function scenario(laggingNode: boolean) {
  return withSettler(async (sql, r, mk) => {
    const w = r.w;
    const lagging = { on: false, head: 0n };
    lagTrace(w, lagging);
    // the true state: the taker's cash is spent by the first match
    let cashSpent = false;
    // what the node answering the simulation shows: the lagging node still has the cash (state at B - 1)
    w.sim = () => (cashSpent && !(laggingNode && lagging.on) ? { revert: { name: 'InsufficientCash', args: [TAKER] } } : {});
    w.onSend = (_s, n) => {
      if (n === 1) {
        w.block += 1n; // match 1 mines in block B
        lagging.head = w.block - 1n; // the node that answers the simulation is at B - 1
        lagging.on = laggingNode;
        cashSpent = true;
        return { status: 1 };
      }
      // the chain: the cash is gone
      return { revert: { name: 'InsufficientCash', args: [TAKER] } };
    };
    const s = mk(sql);
    await drive(s, DIRECT());
    expect(w.sent).toHaveLength(1);
    expect(r.outcomes[0].body.applied).toBeDefined();
    await drive(s, DIRECT(), 4);
    return { sent: w.sent.length, failures: rows<{ n: number }>(sql, 'SELECT n FROM failures'), outcomes: r.outcomes.map((o) => o.body) };
  });
}

describe('adversary R48: a simulation answered by a node behind the previous receipt must not lead to a send', () => {
  it('control: an up-to-date node shows the cash gone, so the second match is found in simulation, nothing is sent, nothing is counted', async () => {
    const d = await scenario(false);
    expect(d.sent).toBe(1);
    expect(d.failures).toEqual([]);
  });

  it('a lagging node: the second match is not sent, and no failure is counted for a revert the previous receipt made foreseeable', async () => {
    const d = await scenario(true);
    expect(d.sent, 'a second transaction was sent on a simulation older than the previous receipt, and it reverted InsufficientCash at the operator\'s cost').toBe(1);
    expect(d.failures).toEqual([]);
  });
});
