// Low-balance and missed-slot alerts (task #219 and the 2026-11-17 keeper stall), against the fake chain in world.ts.
//
// What must hold: a wallet below its threshold is said once and again no sooner than 6 hours later; a top-up stops it;
// a balance that could not be read is never "ok" and never clears what was said; a Rounds slot whose booking deadline
// passed with no round is said once, with what this run read of its house and the cap (facts, never a verdict on why);
// a booked slot never is.

import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { BALANCE_REPEAT_MS, SLOT_GRACE_S } from '../src/extras';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, HOUSE1, HOUSE2, INTERVAL, KEEPER, MON, RESOLVER, type R, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('low wallet balance', () => {
  // No slot is judged in these tests (their clock jumps hours at a time, past slots that have no round).
  beforeEach(() => {
    w.meta.slotSince = 4_000_000_000;
  });

  it('says a wallet below its threshold once, naming it and its balance', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = 2n * MON; // threshold 3
    const o = await run();
    expect(o.status).toBe('quiet');
    expect(o.conditions).toEqual([]);
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain('keeper');
    expect(w.messages[0]).toContain('2.0000 MON');
    expect(w.messages[0]).toContain('3.0000 MON');
    expect(w.pings.at(-1)?.kind).toBe('ok'); // Telegram only: a low wallet does not hold the dead-man check down
    w.now += 300_000;
    await run();
    expect(w.messages).toHaveLength(1);
  });

  it('a balance exactly at its threshold is not below it', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = 3n * MON;
    expect((await run()).status).toBe('quiet');
    expect(w.messages).toEqual([]);
  });

  it('repeats after 6 hours and not before', async () => {
    w.extras.balances[RESOLVER.toLowerCase()] = 1n * MON; // threshold 6
    await run();
    w.now += BALANCE_REPEAT_MS - 300_000;
    await run();
    expect(w.messages).toHaveLength(1);
    w.now += 300_000;
    await run();
    expect(w.messages).toHaveLength(2);
    w.now += BALANCE_REPEAT_MS - 300_000;
    await run();
    expect(w.messages).toHaveLength(2);
    w.now += 300_000;
    await run();
    expect(w.messages).toHaveLength(3);
  });

  it('stops once topped up above the threshold, and says it again if it later falls below', async () => {
    w.extras.balances[HOUSE1.toLowerCase()] = MON; // threshold 1.5
    await run();
    expect(w.messages).toHaveLength(1);
    w.extras.balances[HOUSE1.toLowerCase()] = 50n * MON;
    w.now += 300_000;
    const o = await run();
    expect(o).toMatchObject({ status: 'quiet', conditions: [] });
    expect(w.pings.at(-1)?.kind).toBe('ok');
    // spec change (adversary pass 9, owner 2026-12-02): a top-up counts once it has held 15 minutes, so one stale high
    // read cannot end the alert; nothing is said meanwhile
    expect(Object.keys(w.meta.walletAlerted)).toEqual(['house-1']);
    w.now += 6 * 3600_000 + 300_000;
    await run();
    expect(w.messages).toHaveLength(1);
    expect(w.meta.walletAlerted).toEqual({});
    w.extras.balances[HOUSE1.toLowerCase()] = MON; // falls again, well inside 6 hours of the first alert
    w.now += 300_000;
    await run();
    expect(w.messages).toHaveLength(2);
  });

  it('names each low wallet, in one message', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    w.extras.balances[HOUSE2.toLowerCase()] = MON / 10n;
    await run();
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain('keeper');
    expect(w.messages[0]).toContain('house-2');
    expect(w.messages[0]).not.toContain('resolver');
  });

  it('an alert Telegram did not confirm is not counted as said, and is retried', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    w.telegramOk = false;
    expect((await run()).status).toBe('telegram-failed');
    expect(w.meta.walletAlerted).toEqual({});
    expect(w.pings.at(-1)?.body).toContain('keeper');
    w.telegramOk = true;
    w.now += 300_000;
    await run();
    expect(w.messages).toHaveLength(2);
    expect(Object.keys(w.meta.walletAlerted)).toEqual(['keeper']);
  });

  it('a request that failed is not "ok": no ok ping, and nothing already said is forgotten', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    await run();
    expect(w.messages).toHaveLength(1);
    const before = w.pings.length;
    w.extras.down = true;
    w.extras.balances[KEEPER.toLowerCase()] = 50n * MON; // topped up, but this run cannot see it
    w.now += 300_000;
    await run();
    expect(w.pings.slice(before).filter((p) => p.kind === 'ok')).toEqual([]);
    expect(Object.keys(w.meta.walletAlerted)).toEqual(['keeper']);
  });

  it('with no alert pending, an unreadable balance request is an rpc-error and sends no ok ping', async () => {
    w.extras.down = true;
    const o = await run();
    expect(o.status).toBe('rpc-error');
    expect(w.pings).toEqual([]);
    expect(w.messages).toEqual([]);
  });

  it('one wallet whose balance read failed inside the call is unread: never alerted, never cleared, never ok', async () => {
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    await run();
    w.extras.failBalance.add(KEEPER.toLowerCase());
    w.extras.balances[KEEPER.toLowerCase()] = 50n * MON;
    w.pings.length = 0;
    w.now += 300_000;
    const o = await run();
    expect(o.status).not.toBe('quiet');
    expect(w.pings.filter((p) => p.kind === 'ok')).toEqual([]);
    expect(Object.keys(w.meta.walletAlerted)).toEqual(['keeper']);
    // the other wallets are still read in the same run
    w.extras.balances[HOUSE2.toLowerCase()] = MON / 10n;
    w.now += 300_000;
    await run();
    expect(w.messages.join('\n')).toContain('house-2');
  });
});

describe('wallet, slot and round alerts share one delivery', () => {
  it('a message too small for them all marks only what it carried, so nothing is lost', async () => {
    w.meta.slotSince = 4_000_000_000;
    const C = 1_789_530_060;
    w.now = (C + 1800) * 1000;
    w.rounds = Array.from({ length: 14 }, () => ({ start: C - 900, status: STATUS.Active, up: 1n, down: 1n }));
    for (let id = 1; id <= 14; id++) w.meta.evidence[String(id)] = { start: 'exists', close: 'exists', at: w.now };
    w.extras.balances[KEEPER.toLowerCase()] = MON; // one wallet line, first in the message
    for (let i = 0; i < 4; i++) {
      await run();
      w.now += 300_000;
    }
    const all = w.messages.join('\n');
    expect(w.messages.length).toBeGreaterThan(1); // 14 long lines do not fit one 4,000-character message
    expect(all.match(/Wallet keeper/g)).toHaveLength(1);
    for (let id = 1; id <= 14; id++) expect(all.match(new RegExp(`Round ${id} is UNSETTLED`, 'g'))).toHaveLength(1);
  });
});

describe('missed Rounds slot', () => {
  const S = 248_547 * INTERVAL; // an odd slot index: house 2's slot
  const deadline = S - MIN_LEAD_S;
  const at = (s: number) => (w.now = s * 1000);
  const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
  const round = (start: number, status: number = STATUS.Active): R => ({ start, status, up: 1n, down: 1n });
  /// First a run well before the slot (the watch has been looking since), then the one under test.
  const watching = async () => {
    at(S - 3600);
    await run();
  };

  it('says a slot with no round once its booking deadline has passed, once', async () => {
    await watching();
    at(deadline + SLOT_GRACE_S);
    const o = await run();
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain(new Date(S * 1000).toISOString().replace('.000Z', 'Z'));
    expect(w.messages[0]).toMatch(/slot/i);
    expect(o.conditions).toEqual([]); // an event said once, not a state that stays
    expect(Object.keys(w.meta.slotAlerted)).toEqual([String(S)]);
    at(deadline + SLOT_GRACE_S + 300);
    await run();
    at(deadline + 3 * 3600);
    await run();
    expect(w.messages.filter((m) => m.includes(iso(S)))).toHaveLength(1); // later slots may be said; this one only once
    expect(w.messages[0]).not.toContain(iso(S + INTERVAL));
  });

  it('says nothing before the booking deadline has passed', async () => {
    await watching();
    at(deadline + SLOT_GRACE_S - 1);
    expect((await run()).status).toBe('quiet');
    expect(w.messages).toEqual([]);
  });

  it('does not say a slot that has a round, active or already finished', async () => {
    w.rounds = [round(S)];
    await watching();
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages).toEqual([]);
    // the round settles and leaves the active set; a later run must still know the slot was booked
    w.rounds = [round(S, STATUS.Settled)];
    at(S + 4 * 3600);
    await run();
    expect(w.messages.join('\n')).not.toContain(iso(S)); // later slots, which have no round here, are another matter
  });

  it('a round that was refunded still covers its slot', async () => {
    w.rounds = [{ start: S, status: STATUS.Refunded, reason: 1, up: 1n, down: 0n }];
    await watching();
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages).toEqual([]);
  });

  it('does not judge slots whose deadline passed before the watch began looking', async () => {
    at(deadline + 600); // first ever run, after the deadline
    await run();
    expect(w.messages).toEqual([]);
  });

  it('does not judge while it has not yet read every round (it cannot tell a missing round from an unread one)', async () => {
    w.rounds = Array.from({ length: 100 }, () => round(S - 30 * 86_400, STATUS.Settled));
    await watching(); // reads ids 1-40
    at(deadline + SLOT_GRACE_S);
    await run(); // reads 41-80
    expect(w.meta.lastStatus).not.toBe('rpc-error');
    expect(w.meta.historyCursor).toBeLessThanOrEqual(100);
    expect(w.messages).toEqual([]);
  });

  // Facts only (Codex ROUNDS_WATCH R1 F2-F4, owner 2026-12-02): what this run read, with its time, never why.
  const noVerdict = (m: string) => {
    expect(m).not.toMatch(/MATCH|by-design|explains?/);
    expect(m).toContain('not why the scheduler skipped the slot');
  };

  it('says what the slot house held when this run read it, with the time, and no verdict', async () => {
    w.rounds = [{ start: S - 2 * INTERVAL, status: STATUS.Active, up: 1n, down: 0n }]; // house 2 previous slot, one-sided, never refunded
    w.extras.houseActive = [0n, 1n]; // slot S is house 2's
    await watching();
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages[0]).toContain(`At ${iso(deadline + SLOT_GRACE_S)} this watch read: house 2 held unfinished round 1 (start time ${iso(S - 2 * INTERVAL)})`);
    noVerdict(w.messages[0]);
  });

  it('says how many rounds were active against the cap, and no verdict', async () => {
    w.extras.activeCount = 10n;
    await watching();
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages[0]).toContain('house 2 held no unfinished round; 10 of at most 10 rounds were active');
    noVerdict(w.messages[0]);
  });

  it('a free house and an open cap: the same facts, still no verdict', async () => {
    w.extras.houseActive = [77n, 0n];
    await watching();
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages[0]).toContain('house 2 held no unfinished round');
    noVerdict(w.messages[0]);
  });

  it('says so plainly when the house state could not be read, and still says the slot', async () => {
    await watching();
    w.extras.down = true;
    w.pings.length = 0;
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain('house 2 could not be read; the active-round count could not be read');
    noVerdict(w.messages[0]);
    expect(w.pings.filter((p) => p.kind === 'ok')).toEqual([]); // and a failed read is not ok
  });

  it('retries a slot alert Telegram did not confirm', async () => {
    await watching();
    w.telegramOk = false;
    at(deadline + SLOT_GRACE_S);
    expect((await run()).status).toBe('telegram-failed');
    expect(w.meta.slotAlerted).toEqual({});
    w.telegramOk = true;
    at(deadline + SLOT_GRACE_S + 300);
    await run();
    expect(w.messages).toHaveLength(2);
    expect(Object.keys(w.meta.slotAlerted)).toEqual([String(S)]);
  });

  // Spec change (owner 2026-12-02, adversary pass 10): this was "judges only slots within 6 hours of now". After a watch
  // outage every missed slot is said, a message's worth per run, each once.
  it('after a 3-day watch outage says every missed slot, each once, over a few runs', async () => {
    const since = S - 3 * 86_400; // the watch began looking 3 days ago, then stopped running
    w.meta.slotSince = since;
    w.meta.slotJudgedTo = null;
    w.meta.historyCursor = 1;
    const end = S + 2 * INTERVAL + 1000;
    const expected: number[] = [];
    for (let s = Math.ceil((since + MIN_LEAD_S) / INTERVAL) * INTERVAL; s - MIN_LEAD_S + SLOT_GRACE_S <= end; s += INTERVAL) expected.push(s);
    for (let k = 0; k < 10; k++) {
      at(end + k * 300);
      await run();
    }
    const said = w.messages.flatMap((m) => [...m.matchAll(/Rounds slot (\S+) has NO round/g)].map((x) => Date.parse(x[1]) / 1000));
    expect(said.sort((a, b) => a - b)).toEqual(expected);
    expect(w.messages.length).toBeGreaterThan(1); // more than one message's worth
    expect(w.meta.slotPending).toEqual([]);
  });

  it('judges each missed slot separately', async () => {
    await watching();
    at(S + INTERVAL - MIN_LEAD_S + SLOT_GRACE_S); // both S and S + 2h are past their deadlines, neither has a round
    await run();
    const text = w.messages.join('\n');
    expect(text).toContain(new Date(S * 1000).toISOString().replace('.000Z', 'Z'));
    expect(text).toContain(new Date((S + INTERVAL) * 1000).toISOString().replace('.000Z', 'Z'));
  });
});
