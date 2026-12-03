// Adversary pass 10. Telegram refuses an alert, and in the same run the Durable Object commit rejects (an overloaded or
// resetting object). runWatch rethrows before it reaches the Healthchecks ping, so the Telegram failure never reaches
// /fail: the only channel left says nothing (and the next run is not guaranteed to fare better). Rule broken: "a Telegram
// failure must reach Healthchecks /fail" (src/run.ts header: Healthchecks is the independent path, pinged /fail while any
// round is in an alert condition or Telegram failed).
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
});

describe('adversary 10: a failed commit does not hide a Telegram failure from Healthchecks', () => {
  it('pings /fail when Telegram refused and the state commit threw', async () => {
    const start = 1_789_000_000;
    w.rounds = [{ start, status: STATUS.Active, up: 1n, down: 1n }];
    w.now = (start + 900 + 31 * 60) * 1000;
    w.telegramOk = false;
    const d = deps(w);
    d.state.commit = async () => {
      throw new Error('Durable Object reset');
    };
    await runWatch(cfg, d).catch(() => undefined);
    expect(w.messages.length).toBeGreaterThan(0);
    expect(w.pings.map((p) => p.kind)).toContain('fail');
  });
});
