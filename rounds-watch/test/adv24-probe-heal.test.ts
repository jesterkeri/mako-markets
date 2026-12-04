import { beforeAll, describe, expect, it, vi } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { planSchedule } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL } from './world';

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
beforeAll(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('probe heal', () => {
  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed * 104729);
      const bad: string[] = [];
      const w = freshWorld();
      const T0 = 248_000 * INTERVAL;
      const T1 = T0 + 36 * 3600;
      w.meta.slotSince = T0;
      const rounds: { start: number; house: 0 | 1; done: boolean; open: number; doneAt?: number }[] = [];
      let intent = false;
      let keeperDownUntil = 0;
      const unfinished = (i: number) => !rounds[i].done;
      const delivered = new Map<string, number>();
      const missed = new Set<number>();
      const run = async (t: number, faulty: boolean) => {
        w.now = t * 1000;
        const lag = faulty ? Math.floor((r() - 0.5) * 1700) : 0;
        const stateT = lag > 0 ? t - lag : t;
        const vis = rounds.filter((x) => x.open <= stateT);
        const isDone = (x: { doneAt?: number }) => x.doneAt !== undefined && x.doneAt <= stateT;
        w.rounds = vis.map((x) => ({ start: x.start, open: x.open, status: isDone(x) ? STATUS.Settled : STATUS.Active, up: 1n, down: 1n }));
        const act = ([0, 1] as const).map((h) => { const i = vis.findIndex((x) => x.house === h && !isDone(x)); return i + 1; });
        w.extras.houseActive = [BigInt(act[0]), BigInt(act[1])];
        w.extras.activeCount = BigInt(vis.filter((x) => !isDone(x)).length);
        w.headLagS = lag;
        w.telegramOk = faulty ? r() > 0.4 : true;
        w.rpcDown = faulty ? r() < 0.1 : false;
        w.extras.down = faulty ? r() < 0.1 : false;
        const d = deps(w);
        const real = d.state.commit;
        const realPing = d.ping;
        d.ping = async (k, b) => {
          const ok = await realPing(k, b);
          return faulty ? r() > 0.3 : ok;
        };
        d.state.commit = async (tok, m, n) => {
          const x = faulty ? r() : 1;
          if (x < 0.08) throw new Error('do down');
          if (x < 0.14) {
            await real(tok, m, n);
            throw new Error('answer lost');
          }
          return real(tok, m, n);
        };
        const m0 = w.messages.length;
        await runWatch(cfg, d);
        if (w.telegramOk)
          for (const m of w.messages.slice(m0))
            for (const part of m.split('\n\n')) {
              const s = /Rounds slot (\S+) has NO round/.exec(part)?.[1];
              if (s) delivered.set(s, (delivered.get(s) ?? 0) + 1);
            }
      };
      for (let t = T0; t < T1; t += 60) {
        if (t % 300 === 0) {
          if (intent) intent = false;
          else {
            const hv = ([0, 1] as const).map((h) => {
              const id = rounds.findIndex((x, i) => x.house === h && unfinished(i));
              return { address: cfg.houses[h], activeRoundId: BigInt(id + 1), activeStart: id < 0 ? null : rounds[id].start };
            }) as unknown as Parameters<typeof planSchedule>[0]['houses'];
            const plan = planSchedule({ nowS: t, houses: hv, activeRoundCount: BigInt(rounds.filter((_, i) => unfinished(i)).length), maxActiveRounds: 10n, scheduledStarts: rounds.filter((_, i) => unfinished(i)).map((x) => x.start) }, INTERVAL);
            const a = plan.actions[0];
            if (a) {
              rounds.push({ start: a.startTime, house: a.house, done: false, open: t + 3 });
              intent = true;
            }
          }
        }
        if (r() < 0.002) keeperDownUntil = t + Math.floor((1 + r() * 5) * 3600);
        if (t >= keeperDownUntil && r() < 0.5) {
          const i = rounds.findIndex((x, k) => unfinished(k) && t >= x.start + 960);
          if (i >= 0) { rounds[i].done = true; rounds[i].doneAt = t; }
        }
        if (t % 300 !== 60) continue;
        if (r() < 0.04) continue;
        await run(t, true);
      }
      for (const x of rounds) if (T1 >= x.start + 960) { x.done = true; x.doneAt ??= T1; }
      let t = T1;
      for (let k = 0; k < 60; k++) {
        t += 300;
        for (const x of rounds) if (t >= x.start + 960) { x.done = true; x.doneAt ??= t; }
        await run(t, false);
      }
      const startsSet = new Set(rounds.map((x) => x.start));
      for (let s = Math.ceil((T0 + 600) / INTERVAL) * INTERVAL; s - 600 + 60 <= T1 - 600; s += INTERVAL) if (!startsSet.has(s)) missed.add(s);
      for (const s of missed) if (!delivered.has(new Date(s * 1000).toISOString().replace('.000Z', 'Z'))) bad.push(`missed slot ${s - T0} never said`);
      for (const [s] of delivered) if (startsSet.has(Date.parse(s) / 1000)) bad.push(`booked slot ${s} said`);
      const last = w.pings[w.pings.length - 1];
      if (last?.kind !== 'ok') bad.push(`after healing last ping is ${last?.kind}: ${last?.body.slice(0, 200)}`);
      if (w.meta.failOwedAt !== null) bad.push('failOwedAt stuck');
      if (w.meta.slotPending.length) bad.push('pending stuck ' + w.meta.slotPending.length);
      expect(bad.slice(0, 8)).toEqual([]);
    }, 240_000);
  }
});
