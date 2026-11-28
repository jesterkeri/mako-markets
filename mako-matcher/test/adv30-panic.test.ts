// Adversary R30: the plan 6.2 revert table says a revert that is not one of its rows ("a panic, an empty revert,
// another error") stops that market and alerts. A Solidity Panic(uint256) decodes (viem adds it to every error ABI)
// with a bigint first argument, and onRevert read that argument as an order hash before looking at the error's name.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { DIRECT, drive, rows, withSettler } from './settle-helpers';
import type { Rig } from './settle-world';

// Panic(0x11): arithmetic overflow, as the compiler emits it (selector 0x4e487b71, one uint256).
const PANIC_11 = '0x4e487b710000000000000000000000000000000000000000000000000000000000000011' as Hex;

/// Makes the fake node's trace for the match call show a Panic revert (the world encodes only the exchange's own errors).
function panicTraces(r: Rig, only: { sentOnly: boolean }, state: { sending: boolean }) {
  const w = r.w as unknown as { matchTrace: (...a: unknown[]) => Record<string, unknown> };
  const orig = w.matchTrace.bind(w);
  w.matchTrace = (...a) => {
    const t = orig(...a);
    if (only.sentOnly && !state.sending) return t;
    t.error = 'execution reverted';
    t.output = PANIC_11;
    return t;
  };
}

describe('a Panic revert is "not a row of the table": stop that market, never throw', () => {
  it('found in the simulation: the market is stopped and nothing is sent', async () => {
    await withSettler(async (sql, r, mk) => {
      panicTraces(r, { sentOnly: false }, { sending: false });
      r.w.sim = () => ({ revert: { name: 'Reentrancy' } }); // marks the simulated call as failing; the trace output is the Panic
      await drive(mk(sql), DIRECT());
      expect(r.w.sent).toEqual([]);
      expect(r.outcomes).toHaveLength(1);
      expect(r.outcomes[0].body.stopMarket).toMatch(/unrecognised revert \(Panic\)/);
      expect(r.alerts.map((a) => a.code)).toContain('unknown_revert');
      expect(rows(sql, 'SELECT * FROM pending')).toEqual([]);
    });
  });

  it('found in a sent transaction: the market is stopped and the in-flight row is resolved', async () => {
    await withSettler(async (sql, r, mk) => {
      // the simulation is clean; only the mined transaction's own trace shows the Panic
      const state = { sending: false };
      panicTraces(r, { sentOnly: true }, state);
      r.w.onSend = () => {
        state.sending = true;
        return { status: 0, revert: { name: 'Reentrancy' } };
      };
      await drive(mk(sql), DIRECT());
      expect(r.w.sent).toHaveLength(1);
      expect(r.outcomes).toHaveLength(1);
      expect(r.outcomes[0].body.stopMarket).toMatch(/unrecognised revert \(Panic\)/);
      expect(rows(sql, 'SELECT * FROM in_flight')).toEqual([]);
    });
  });
});
