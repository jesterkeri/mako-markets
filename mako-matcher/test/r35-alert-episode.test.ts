// R35 follow-up pins: an outage alert is one row per episode, a new episode after a recovery alerts again, and an
// episode that lasts into a new UTC day alerts once more.
import { beforeEach, describe, expect, it } from 'vitest';
import { fresh, fund, type Harness } from './harness';
import { vec } from './vectors';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const count = async (code: string) => (await h.alerts()).filter((a) => a.code === code).length;
const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) {
    h.w.nowMs += 10_000;
    await h.tick();
  }
};

describe('R35: outage alerts per episode', () => {
  // spec change (adversary R43): one alert per code per UTC day, so a node that comes and goes cannot flood the table
  it('down, up, down again the same day: one alert; a new day of the same outage: one more', async () => {
    const ask = vec('directMakerSell');
    fund(h.w, ask.order, 500_000_000n);
    expect((await h.place(ask)).json).toMatchObject({ ok: true, booked: true });

    h.w.fail = () => 'down';
    await ticks(5);
    expect(await count('log_read_failed')).toBe(1);

    h.w.fail = null;
    await ticks(1);
    h.w.fail = () => 'down';
    await ticks(5);
    expect(await count('log_read_failed')).toBe(1);

    h.w.nowMs += 86_400_000;
    await ticks(5);
    expect(await count('log_read_failed')).toBe(2);
  });

  it('intakes during a node outage leave one chain_read_failed alert', async () => {
    h.w.fail = (m) => (m === 'eth_call' ? 'down' : null);
    for (const name of ['directMakerSell', 'directTakerBuy'] as const) {
      const o = vec(name);
      fund(h.w, o.order, 500_000_000n);
      expect((await h.place(o)).json).toMatchObject({ ok: false, code: 'chain_read_failed' });
    }
    expect(await count('chain_read_failed')).toBe(1);
  });
});
