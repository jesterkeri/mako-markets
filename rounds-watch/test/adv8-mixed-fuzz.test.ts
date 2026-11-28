// Adversary pass 8: everything at once. A healthy scheduler, a keeper with outages (so rounds go unsettled and slots are
// skipped by design), four wallets whose balances random-walk across their thresholds, and faults on the watch side: the round
// read refused while the wallet read works, the wallet read refused, Telegram refusing, runs lost. Checks the delivery rules
// that span all three alert kinds: a refused Telegram send always reaches /fail, a delivered one never does, a wallet is not
// repeated within 6 h unless a read at or above its threshold came between, and no line is delivered twice.
import { decodeFunctionData, type Hex } from 'viem';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { BALANCE_REPEAT_MS } from '../src/extras';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { planSchedule } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, makeFetch, RPC } from './world';
import { isExtra } from './extras-fake';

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
});

describe('adversary 8: mixed alerts, faults on every side', () => {
  for (let seed = 1; seed <= 25; seed++) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed * 7919);
      const bad: string[] = [];
      const w = freshWorld();
      const T0 = 248_000 * INTERVAL;
      const T1 = T0 + 2 * 86_400;
      w.meta.slotSince = T0;
      const rounds: { start: number; house: 0 | 1; done: boolean; open: number }[] = [];
      let intent = false;
      let keeperDownUntil = 0;
      const addrs = cfg.wallets.map((x) => x.address.toLowerCase());
      const low = [false, false, false, false];
      const lastSaid: (number | undefined)[] = [undefined, undefined, undefined, undefined];
      const clearedSince = [true, true, true, true];
      const seenSlot = new Map<string, number>();
      const seenRound = new Map<string, number>();
      const unfinished = (i: number) => !rounds[i].done;
      let roundsDown = false;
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
          if (i >= 0) rounds[i].done = true;
        }
        if (t % 300 !== 60) continue;
        if (r() < 0.04) continue;
        w.now = t * 1000;
        w.rounds = rounds.map((x) => ({ start: x.start, open: x.open, status: x.done ? STATUS.Settled : STATUS.Active, up: 1n, down: 1n }));
        const act = ([0, 1] as const).map((h) => rounds.findIndex((x, i) => x.house === h && unfinished(i)) + 1);
        w.extras.houseActive = [BigInt(act[0]), BigInt(act[1])];
        w.extras.activeCount = BigInt(rounds.filter((_, i) => unfinished(i)).length);
        for (let i = 0; i < 4; i++) {
          if (r() < 0.02) low[i] = !low[i];
          const thr = cfg.wallets[i].thresholdWei;
          w.extras.balances[addrs[i]] = low[i] ? thr / 2n : thr * 10n;
        }
        w.telegramOk = r() > 0.3;
        w.extras.down = r() < 0.05;
        w.extras.failBalance = new Set(r() < 0.05 ? [addrs[Math.floor(r() * 4)]] : []);
        roundsDown = r() < 0.06;
        w.rpcDown = false;
        const base = makeFetch(w);
        const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (roundsDown && String(input).startsWith(RPC)) {
            const c = JSON.parse(String(init?.body)) as { params: [{ to: Hex; data: Hex }] };
            const to = c.params[0].to.toLowerCase();
            if (to !== MULTICALL3.toLowerCase()) return new Response('limited', { status: 503 });
            const calls = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data }).args![0] as readonly { callData: Hex }[];
            if (!isExtra(calls[0].callData)) return new Response('limited', { status: 503 });
          }
          return base(input, init);
        }) as typeof fetch;
        const d = deps(w);
        d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
        const m0 = w.messages.length;
        const p0 = w.pings.length;
        const readable = (i: number) => !w.extras.down && !w.extras.failBalance.has(addrs[i]);
        const o = await runWatch(cfg, d);
        const msgs = w.messages.slice(m0);
        const pings = w.pings.slice(p0);
        const refused = msgs.length > 0 && !w.telegramOk;
        const failPing = pings.find((p) => p.kind === 'fail');
        if (o.status !== 'lease-lost') {
          if (refused && !failPing) bad.push(`t=${t - T0}: Telegram refused, no /fail (status ${o.status})`);
          if (refused && failPing && !failPing.body.includes('TELEGRAM DELIVERY FAILED')) bad.push(`t=${t - T0}: /fail without the Telegram claim`);
          if (!refused && failPing?.body.includes('TELEGRAM DELIVERY FAILED')) bad.push(`t=${t - T0}: false "TELEGRAM DELIVERY FAILED"`);
        }
        for (let i = 0; i < 4; i++) {
          if (readable(i) && !low[i]) clearedSince[i] = true;
          const said = w.telegramOk && msgs.some((m) => m.includes(`Wallet ${cfg.wallets[i].label} `));
          if (said) {
            if (!low[i]) bad.push(`t=${t - T0}: said healthy wallet ${cfg.wallets[i].label}`);
            const prev = lastSaid[i];
            if (prev !== undefined && !clearedSince[i] && t * 1000 - prev < BALANCE_REPEAT_MS) bad.push(`t=${t - T0}: ${cfg.wallets[i].label} repeated after ${(t * 1000 - prev) / 3.6e6} h`);
            lastSaid[i] = t * 1000;
            clearedSince[i] = false;
          }
        }
        if (w.telegramOk)
          for (const m of msgs)
            for (const part of m.split('\n\n')) {
              const s = /Rounds slot (\S+) has NO round/.exec(part)?.[1];
              if (s) seenSlot.set(s, (seenSlot.get(s) ?? 0) + 1);
              const u = /^Round (\d+) is UNSETTLED/.exec(part)?.[1];
              if (u) seenRound.set(u, (seenRound.get(u) ?? 0) + 1);
            }
      }
      for (const [s, n] of seenSlot) if (n > 1) bad.push(`slot ${s} delivered ${n} times`);
      for (const [s, n] of seenRound) if (n > 1) bad.push(`round ${s} delivered ${n} times`);
      expect(bad.slice(0, 8)).toEqual([]);
    }, 120_000);
  }
});
