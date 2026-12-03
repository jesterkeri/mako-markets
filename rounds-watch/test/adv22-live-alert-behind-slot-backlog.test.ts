// Adversary pass 22. After a watch outage every missed slot is said (owner 2026-12-02), "a message's worth per run". Those
// slot lines are history, and src/run.ts puts every one of them AHEAD of the round lines in the one Telegram message
// (`[...extraLines, ...lines]`, and `ready.slice(0, included - extraDue.length)`): a round line is delivered only once ALL
// pending slot lines fit in the message too. So a round that is unsettled right now is not said by Telegram while a backlog of
// old missed slots drains, a message's worth (7 to 9 lines) per run: with 36 slots (a 3 day outage) the first message holds no
// round line at all, and with the 84 the pending list can hold it waits about ten runs (50 minutes).
// Spec: README "How it finds rounds" / opening: the watch "tells Joshua, once per round: a two-sided round still unsettled 30
// minutes after close"; "Delivery": an alert "is retried every run until" Telegram confirms it; goal: an alert "said too late".
// Observable wrong behaviour: the first run after the outage sends a Telegram message full of old slot lines and not the live
// unsettled-round alert (Healthchecks gets only the condition summary, never the line with the report check).
// The obvious fix (round lines first, or room reserved for them in the message) makes this pass.
import { beforeEach, describe, expect, it } from 'vitest';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const SLOT0 = 248_000 * INTERVAL;
const NOW = SLOT0 + 3 * 86_400;
beforeEach(() => {
  w = freshWorld();
  w.now = NOW * 1000;
  // one two-sided round, closed an hour ago, still active
  w.rounds.push({ start: NOW - 3600 - 900, status: 1, up: 1n, down: 1n });
});

const said = (needle: string) => w.messages.some((m) => m.includes(needle));
const slotLinesIn = (m: string) => m.split('\n\n').filter((p) => p.includes('has NO round')).length;

describe('adversary 22: a live round alert is not held behind a backlog of old slot alerts', () => {
  it('control: no backlog, the first Telegram message carries the unsettled-round alert', async () => {
    w.meta.slotSince = NOW; // nothing to judge
    await runWatch(cfg, deps(w));
    expect(said('Round 1 is UNSETTLED')).toBe(true);
  });

  it('a 3 day watch outage (36 missed slots): the first message after it carries the unsettled-round alert', async () => {
    w.meta.slotSince = SLOT0 - 700;
    w.meta.slotJudgedTo = SLOT0; // the watch last judged a slot 3 days ago
    const o = await runWatch(cfg, deps(w));
    expect(o.status).toBe('alerting');
    expect(w.messages.length, 'one Telegram message this run').toBe(1);
    expect(slotLinesIn(w.messages[0]), 'the message is a message of old slot lines').toBeGreaterThan(5);
    expect(said('Round 1 is UNSETTLED'), 'the unsettled round, a live condition, is not in the message').toBe(true);
  });
});
