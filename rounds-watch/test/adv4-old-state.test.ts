// Adversary pass 4 on 799ccb5: state written by the live f1fe72c Worker (no wallet or slot fields, even the legacy
// `cursor`/`open` keys) must be read by this version without a flood of slot alerts, a crash, or lost round alerts.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import type { Meta } from '../src/state';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
});

describe('adversary 4: the first run after deploy over the live Worker state', () => {
  it('says no slot for rounds it already knew, keeps a pending round alert, and is quiet', async () => {
    const S = 248_547 * INTERVAL;
    const nowS = S - 3600 + 60; // one hour before slot S, a run minute
    w.now = nowS * 1000;
    // live state of f1fe72c: round 2 (booked for S, still active), round 1 settled long ago, a NoPrice alert pending for round 1
    w.rounds = [
      { start: S - 2 * INTERVAL, status: STATUS.Refunded, reason: 3, up: 1n, down: 1n },
      { start: S, status: STATUS.Active, up: 1n, down: 1n },
    ];
    w.meta = {
      historyCursor: 3,
      active: [2],
      activeCursor: 0,
      noPrice: { '1': { startTime: S - 2 * INTERVAL, closeTime: S - 2 * INTERVAL + 900 } },
      alerted: {},
      evidence: {},
      hcCursor: 0,
      lastStatus: 'alerting',
      lastRunAt: w.now - 300_000,
    } as unknown as Meta;
    const o1 = await runWatch(cfg, deps(w));
    expect(o1.status).not.toBe('rpc-error');
    expect(w.messages.join('\n')).toContain('Round 1 REFUNDED NoPrice');
    expect(w.messages.join('\n')).not.toContain('Rounds slot');
    // the deadline of S passes with its round booked: still no slot alert, and the pending NoPrice alert is gone once said
    w.now = (S - 600 + 120) * 1000;
    const before = w.messages.length;
    await runWatch(cfg, deps(w));
    expect(w.messages.slice(before).join('\n')).not.toContain('Rounds slot');
    expect(w.meta.noPrice).toEqual({});
  });
});
