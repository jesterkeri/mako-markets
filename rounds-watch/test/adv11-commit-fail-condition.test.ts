// Adversary pass 11. A round is unsettled (an alert condition). Telegram confirms the alert, but the state commit fails
// (the Durable Object answers { ok: false }, e.g. the lease expired). runWatch returns 'lease-lost' and pings nothing: not
// /fail, although a round is in an alert condition, and not ok. Every later run that also fails to commit does the same,
// so Healthchecks never gets /fail for a round that is unsettled, only (after the grace) a missing-ping alarm.
// Spec (brief): "Healthchecks is the independent path: /fail whenever Telegram failed or any round is in an alert
// condition". The fail path for an uncommitted run was added only for 'telegram-failed' (adversary pass 10).
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, type World } from './world';

let w: World;
const start = 1_789_000_000;

beforeEach(() => {
  w = freshWorld();
  w.rounds = [{ start, status: STATUS.Active, up: 1n, down: 1n }];
  w.now = (start + 900 + 31 * 60) * 1000;
});

describe('adversary 11: an unsettled round reaches /fail even when the run could not commit its state', () => {
  it('pings /fail when Telegram confirmed the alert but the commit returned ok:false', async () => {
    const d = deps(w);
    d.state.commit = async () => ({ ok: false });
    const out = await runWatch(cfg, d);
    expect(out.conditions.length, 'a round is in an alert condition').toBe(1);
    expect(w.pings.map((p) => p.kind), 'no /fail for an unsettled round').toEqual(['fail']);
  });
});
