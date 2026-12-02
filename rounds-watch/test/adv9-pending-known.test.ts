// Adversary pass 9. A missed-slot alert is kept pending until Telegram confirms it. The pending slot is never checked
// again against the rounds read since: if a later run reads a round that starts at that slot (a lagging RPC node first
// answered a roundCount that left it out), the alert is still sent, saying "NO round ... no round starts then" in a run
// that has just read one. Rule broken: an alert must never state a slot missed although a round starts then (owner
// 2026-12-02: a missed-slot alert states only facts this run read).
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { SLOT_GRACE_S } from '../src/extras';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, type World } from './world';

let w: World;
const run = () => runWatch(cfg, deps(w));
const at = (s: number) => (w.now = s * 1000);
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const S = 248_547 * INTERVAL;
const deadline = S - MIN_LEAD_S;

beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('adversary 9: a pending slot alert is re-checked against the rounds read since', () => {
  it('does not say a slot missed once a later run reads a round that starts at it', async () => {
    at(S - 3600);
    await run(); // the watch is looking
    // Run 1: the node answers from a block before the booking landed (round list without it), and Telegram refuses.
    w.telegramOk = false;
    at(deadline + SLOT_GRACE_S);
    await run();
    expect(w.meta.slotPending).toContain(S);
    // Run 2: the node has caught up. The round for slot S is read; Telegram works again.
    w.rounds = [{ start: S, status: STATUS.Active, up: 1n, down: 1n }];
    w.telegramOk = true;
    w.messages.length = 0;
    at(deadline + SLOT_GRACE_S + 300);
    await run();
    expect(w.messages.filter((m) => m.includes(`slot ${iso(S)}`))).toEqual([]);
    expect(w.meta.slotPending).not.toContain(S);
  });
});
