// The cap history (adversary pass 6 fix): the scheduler reads the active-round cap at its own run, so a skipped slot is
// judged on the cap as the watch saw it around that run, never on the cap at the alert.
import { describe, expect, it } from 'vitest';
import { capAt, noteCap, SCHEDULER_PERIOD_S, type CapSpan } from '../src/extras';

const x = (count: bigint | null, max: bigint | null = 10n) => ({ balances: [], houseActive: [0n, 0n] as [bigint, bigint], activeCount: count, maxActive: max });
const T = 1_789_000_000;

describe('noteCap and capAt', () => {
  it('consecutive runs with the same answer make one span; a change starts another', () => {
    const seen: CapSpan[] = [];
    noteCap(seen, x(10n), T);
    noteCap(seen, x(10n), T + SCHEDULER_PERIOD_S);
    noteCap(seen, x(9n), T + 2 * SCHEDULER_PERIOD_S);
    expect(seen).toEqual([
      { full: true, from: T, to: T + SCHEDULER_PERIOD_S },
      { full: false, from: T + 2 * SCHEDULER_PERIOD_S, to: T + 2 * SCHEDULER_PERIOD_S },
    ]);
    expect(capAt(seen, T + 100)).toBe('full');
    expect(capAt(seen, T + SCHEDULER_PERIOD_S + 100)).toBe('unknown'); // between two runs that disagree
    expect(capAt(seen, T + 2 * SCHEDULER_PERIOD_S)).toBe('open');
    expect(capAt(seen, T - 1)).toBe('unknown');
  });
  it('a gap of missed runs is not bridged, even when both sides agree', () => {
    const seen: CapSpan[] = [];
    noteCap(seen, x(1n), T);
    noteCap(seen, x(1n), T + 3 * SCHEDULER_PERIOD_S);
    expect(seen).toHaveLength(2);
    expect(capAt(seen, T + SCHEDULER_PERIOD_S)).toBe('unknown');
  });
  it('an unread cap or no read at all records nothing', () => {
    const seen: CapSpan[] = [];
    noteCap(seen, null, T);
    noteCap(seen, x(null), T);
    noteCap(seen, x(1n, null), T);
    expect(seen).toEqual([]);
  });
});
