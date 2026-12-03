// Adversary pass 16. Telegram CONFIRMS a missed-slot alert and a low-wallet alert, then the Durable Object commit throws once
// (a transient reset; the very next call would succeed). The run keeps its in-memory "said" marks, saves nothing, and ends:
// the next run, five minutes later, says the same slot and the same wallet again (the wallet inside its 6 hours).
// Spec: "Missed slot: every ... slot ... is said exactly once", "again no sooner than 6 hours after the last delivered alert",
// goal "an alert ... said twice ... a wallet repeated within 6 hours of its last delivery", under faults "a commit that fails".
// The obvious fix is one retry of a commit that threw (a Durable Object call budget of 4 of 20 is free: README "3 Durable
// Object calls, 19 of the 20 allowed"); a commit that answers ok:false (lease lost) is a different case and is not retried here.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, HOUSE1, INTERVAL, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
});

describe('adversary 16: a commit that throws once must not make the next run say everything again', () => {
  it('control: with every commit succeeding the slot and the wallet are said once', async () => {
    const T0 = 248_000 * INTERVAL;
    w.meta.slotSince = T0;
    w.meta.slotJudgedTo = T0 + INTERVAL;
    w.now = (T0 + 2 * INTERVAL - 600 + 200) * 1000;
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    await runWatch(cfg, deps(w));
    w.now += 300_000;
    await runWatch(cfg, deps(w));
    const text = w.messages.join('\n\n');
    expect(text.match(/Rounds slot \S+ has NO round/g) ?? []).toHaveLength(1);
    expect(text.match(/Wallet house-1 /g) ?? []).toHaveLength(1);
  });

  it('says a wallet and a slot once, although the first commit threw after Telegram confirmed them', async () => {
    const T0 = 248_000 * INTERVAL;
    w.meta.slotSince = T0;
    w.meta.slotJudgedTo = T0 + INTERVAL; // the slot after this one is the one to judge
    const slot = T0 + 2 * INTERVAL;
    w.now = (slot - 600 + 200) * 1000; // 200 s past its booking deadline, no round booked
    w.extras.balances[HOUSE1.toLowerCase()] = MON; // house-1 threshold 1.5 MON

    const d1 = deps(w);
    const realCommit = d1.state.commit;
    let calls = 0;
    d1.state.commit = async (t, m, n) => {
      if (calls++ === 0) throw new Error('Durable Object reset');
      return realCommit(t, m, n);
    };
    await runWatch(cfg, d1);

    w.now += 300_000;
    await runWatch(cfg, deps(w));

    const text = w.messages.join('\n\n');
    expect(text.match(/Rounds slot \S+ has NO round/g) ?? [], 'the slot was said twice').toHaveLength(1);
    expect(text.match(/Wallet house-1 /g) ?? [], 'the wallet was repeated 5 minutes after its first alert').toHaveLength(1);
  });
});
