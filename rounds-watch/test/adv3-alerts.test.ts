// Adversary pass 3 on 69e2920 (low-wallet and missed-slot alerts). Each test names a claim or a delivery guarantee the
// code breaks. Uses the package's own fake chain (world.ts); nothing leaves the machine.

import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { SLOT_GRACE_S } from '../src/extras';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

const S = 248_547 * INTERVAL; // an odd slot index: house 2's slot (index 1 in cfg.houses)
const deadline = S - MIN_LEAD_S;
const at = (s: number) => (w.now = s * 1000);
const isoS = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

describe('the by-design verdict on a missed slot, when the house was busy at the scheduler last chance', () => {
  it('house 2 busy at S - 900 (the last tick that can book S), freed at S - 700, then booked for its NEXT slot at S - 600: still a by-design skip, never "does NOT match"', async () => {
    // Slot S is house 2's. Its previous round (slot S - 4 h, id 1) was never refunded, so house 2 was busy at every
    // scheduler tick up to S - 900, the last that can book S (plan.ts upcomingSlots: slot >= now + 780). The keeper
    // refunds it at S - 700. At the tick S - 600 the scheduler's upcoming slots are S + 2 h (house 1, already booked) and
    // S + 4 h (house 2, free): it books S + 4 h as round 2. Nothing is wrong with the scheduler.
    w.rounds = [{ start: S - 2 * INTERVAL, status: STATUS.Active, up: 1n, down: 0n }];
    w.extras.houseActive = [0n, 1n];
    at(S - 3600);
    await runWatch(cfg, deps(w));
    at(S - 840);
    await runWatch(cfg, deps(w)); // the watch sees house 2 busy, after the scheduler's last chance
    w.rounds = [
      { start: S - 2 * INTERVAL, status: STATUS.Refunded, reason: 1, up: 1n, down: 0n },
      { start: S + 2 * INTERVAL, status: STATUS.Active, up: 0n, down: 0n },
    ];
    w.extras.houseActive = [0n, 2n]; // house 2 now holds the S + 4 h round
    at(deadline + SLOT_GRACE_S);
    await runWatch(cfg, deps(w));
    const said = w.messages.join('\n');
    expect(said).toContain(`Rounds slot ${isoS(S)} has NO round`);
    // Sending the owner to the scheduler's logs, DRY_RUN and key, and calling its behaviour a non-match, is false here.
    expect(said).not.toContain('does NOT match');
  });
});

describe('a missed slot alert is lost for good when Telegram stays down past the 6 hour look-back', () => {
  it('a slot missed at its deadline is still said once Telegram is back, however long it was down', async () => {
    at(S - 3600);
    await runWatch(cfg, deps(w)); // the watch has been looking since before the slot
    w.telegramOk = false;
    // Telegram is down from the deadline for 7 hours, one run every 5 minutes; every run reaches Healthchecks /fail
    for (let t = deadline + SLOT_GRACE_S; t <= deadline + SLOT_GRACE_S + 7 * 3600; t += 300) {
      at(t);
      await runWatch(cfg, deps(w));
    }
    expect(w.meta.slotAlerted[String(S)]).toBeUndefined(); // Telegram confirmed nothing
    const attemptsWhileDown = w.messages.length;
    w.telegramOk = true;
    at(deadline + SLOT_GRACE_S + 7 * 3600 + 300);
    await runWatch(cfg, deps(w));
    // "An alert counts as said only once Telegram confirms it; until then it is retried every run" (run.ts header):
    // slot S was never confirmed, so it must be delivered now.
    expect(w.messages.slice(attemptsWhileDown).join('\n')).toContain(`Rounds slot ${isoS(S)} has NO round`);
    expect(w.meta.slotAlerted[String(S)]).toBeDefined();
  });
});
