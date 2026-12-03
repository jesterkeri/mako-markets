// Adversary pass 22. `deps.state.advanceHcCursor` is the Durable Object call that clears the owed /fail after Healthchecks
// ACCEPTED one (src/run.ts, the committed and rpc-error paths). Unlike `commit` it is not wrapped: if it throws, runWatch
// rejects, the owed failure stays in the saved state although the /fail it was owed to has just been accepted, and the next
// healthy run pings /fail again with the body "TELEGRAM DELIVERY FAILED at <time>; no /fail for it was accepted until now."
// That is false (one was accepted a run earlier) and it holds Healthchecks at /fail for one more cycle with nothing wrong.
// Spec: README "Delivery": the owed failure is "remembered, and every later run ... pings /fail with its time until
// Healthchecks accepts one"; goals: "a /fail that never stops once things are fine", "a ping body that lies", "Durable Object
// failures". The obvious fix (catch and retry the clearing call, as commit is) makes this pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, MON, type World } from './world';

let w: World;
const T0 = 1_800_000_000;
beforeEach(() => {
  w = freshWorld();
  w.meta.slotSince = T0 + 10 * 86_400; // no slot is judged
  w.extras.balances[KEEPER.toLowerCase()] = 1n * MON; // keeper below its 3 MON threshold: one wallet line to say
});

const failBodies = () => w.pings.filter((p) => p.kind === 'fail').map((p) => p.body);

describe('adversary 22: a cleared-owed call that throws does not make the next run claim no /fail was accepted', () => {
  it('control: the clearing call works, the healthy run after sends no /fail', async () => {
    w.now = T0 * 1000;
    w.telegramOk = false;
    await runWatch(cfg, deps(w));
    expect(failBodies().length).toBe(1); // Telegram refused: /fail accepted
    w.now = (T0 + 300) * 1000;
    w.telegramOk = true;
    await runWatch(cfg, deps(w));
    expect(failBodies().length).toBe(1); // healthy: nothing more on /fail
    expect(w.pings.at(-1)?.kind).toBe('ok');
  });

  it('the clearing call throws once after an accepted /fail: the next healthy run does not say none was accepted', async () => {
    w.now = T0 * 1000;
    w.telegramOk = false;
    const d = deps(w);
    d.state.advanceHcCursor = async () => {
      throw new Error('Durable Object overloaded');
    };
    await runWatch(cfg, d).catch(() => undefined); // the first run's /fail was accepted (deps.ping returns true)
    expect(failBodies().length).toBe(1);
    w.now = (T0 + 300) * 1000;
    w.telegramOk = true;
    await runWatch(cfg, deps(w));
    const lies = failBodies().filter((b) => b.includes('no /fail for it was accepted'));
    expect(lies, 'second /fail claims none was accepted, but the first one was').toEqual([]);
  });
});
