// Adversary pass 23. A NoPrice refund is stored from the one read that found it, and a refunded round is never read again
// (README "How it finds rounds": "a refunded round never changes, so it is not re-read"). One bad answer from a load-balanced
// node therefore becomes the stored record for good. Here the node answers one read of a refunded round with an impossible
// start time (outside any date); building the alert line then throws (`iso` uses toISOString), the run ends as an RPC failure,
// and the poisoned record is committed (a thrown run still commits `meta`). Every later run, with the node healthy again,
// builds the same line from the same stored record and throws again: the NoPrice alert is never said, and neither is any round
// or slot alert (the run never reaches Telegram), while the check stays silent (an rpc-error run sends no ping).
// Spec: README opening ("tells Joshua, once per round ... a round that refunded NoPrice"); Delivery ("an alert counts as said only
// when Telegram confirms it, and is retried every run until then"); goal list: "wedges so later runs repeat or lose work", "state
// ... corrupted across runs", "partial reads / success with a wrong body".
// The obvious fix (validate a round's times before storing it, or build the line without throwing) makes this pass.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { REFUND_REASON, STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const NOW = 248_000 * INTERVAL + 5 * 3600;
beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation((...a) => { if (process.env.ADV_DEBUG) console.log(...a); });
});

describe('adversary 23: one bad read of a refunded round must not wedge the watch', () => {
  it('control: the same refund read correctly is said', async () => {
    w = freshWorld();
    w.now = NOW * 1000;
    w.meta.slotSince = NOW * 2;
    w.rounds.push({ start: NOW - 7200, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n });
    await runWatch(cfg, deps(w));
    expect(w.messages.some((m) => m.includes('Round 1 REFUNDED NoPrice'))).toBe(true);
  });

  it('a node that answers the refunded round once with an impossible start time: later healthy runs still say the refund', async () => {
    w = freshWorld();
    w.now = NOW * 1000;
    w.meta.slotSince = NOW * 2;
    const good = { start: NOW - 7200, status: STATUS.Refunded, reason: REFUND_REASON.NoPrice, up: 1n, down: 1n };
    w.rounds.push({ ...good, start: 10_000_000_000_000 }); // the bad answer: a start time beyond any date
    const first = await runWatch(cfg, deps(w));
    expect(first.status).toBe('rpc-error');
    // the node is healthy again and reports the true round
    w.rounds[0] = good;
    for (let i = 1; i <= 5; i++) {
      w.now += 300_000;
      await runWatch(cfg, deps(w));
    }
    expect(w.messages.some((m) => m.includes('Round 1 REFUNDED NoPrice')), 'five healthy runs later the refund was never said').toBe(true);
  });
});
