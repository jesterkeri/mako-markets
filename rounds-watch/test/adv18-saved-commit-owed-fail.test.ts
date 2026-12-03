// Adversary pass 18. Telegram REFUSES a low-wallet line; the run pings /fail (Healthchecks accepts it) but its first commit
// THROWS after the Durable Object saved the state (the answer was lost, e.g. a connection reset), so the retry is refused
// ("lease lost") and the run ends as lease-lost with its state SAVED, including `failOwedAt`. README: "If the first was saved
// and only its answer lost, the second is refused and the run ends as lease-lost with its state saved."
// The accepted /fail is never reported back to the Durable Object (the `!committed` branch of runWatch ignores the ping's
// answer and never calls advanceHcCursor with the owed time), so the saved state still says "no /fail accepted". The next
// run, with Telegram working again and nothing else wrong, pings /fail instead of `ok`, and its body states that no /fail
// for the failure was accepted, which is false.
// Spec: "Healthchecks is the independent path: `/fail` whenever Telegram failed or any round is in an alert condition,
// `ok` otherwise" and the goal "a ping body that lies, a `/fail` that never stops once things are fine".
// The obvious fix (clear the owed failure through advanceHcCursor once that /fail is accepted, saved state or not) makes
// the second run ping `ok`.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, HOUSE1, INTERVAL, MON, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
});

describe('adversary 18: an accepted /fail must clear the owed failure even when the commit answer was lost', () => {
  it('control: with every commit answering, the run after a refused Telegram line that reached /fail pings ok', async () => {
    w.now = (248_000 * INTERVAL + 1000) * 1000; // mid-slot: no slot deadline falls inside this test
    w.meta.slotSince = 248_000 * INTERVAL;
    w.extras.balances[HOUSE1.toLowerCase()] = MON; // house-1 threshold 1.5 MON: low
    w.telegramOk = false;
    await runWatch(cfg, deps(w));
    expect(w.pings.map((p) => p.kind)).toEqual(['fail']);

    w.telegramOk = true;
    w.now += 300_000;
    await runWatch(cfg, deps(w));
    expect(w.pings.map((p) => p.kind)).toEqual(['fail', 'ok']);
  });

  it('the run after an accepted /fail pings ok, although the first commit threw after saving', async () => {
    w.now = (248_000 * INTERVAL + 1000) * 1000;
    w.meta.slotSince = 248_000 * INTERVAL;
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    w.telegramOk = false;

    const d1 = deps(w);
    const saved = d1.state.commit;
    let calls = 0;
    d1.state.commit = async (t, m, n) => {
      if (calls++ === 0) {
        await saved(t, m, n); // the Durable Object stored it and released the lease...
        throw new Error('Durable Object reset'); // ...but the answer never arrived
      }
      return { ok: false }; // the retry finds the lease already released
    };
    const o1 = await runWatch(cfg, d1);
    expect(o1.status).toBe('lease-lost');
    expect(w.pings.map((p) => p.kind), 'the first run must have pinged /fail').toEqual(['fail']);
    // fix of pass 18 (disclosed): the accepted /fail now clears the owed failure in this run, so the precondition checks
    // only that the first commit saved the state
    expect(w.meta.lastStatus, 'the state was saved').not.toBeNull();

    // Telegram works again; Healthchecks accepted the /fail above; nothing is wrong now
    w.telegramOk = true;
    w.now += 300_000;
    await runWatch(cfg, deps(w));

    const second = w.pings.slice(1);
    expect(second.map((p) => p.kind), 'a /fail was already accepted for that Telegram failure').toEqual(['ok']);
    expect(second.some((p) => p.body.includes('no /fail for it was accepted')), 'the body must not claim no /fail was accepted').toBe(false);
  });
});
