// Adversary R31: plan 6.2 revert table, row "Expired(hash), Overfill(hash), PartyRefused(hash), SelfMatch, PriceNotCrossed,
// WrongKind": "Drops that order, or abandons the match, and alerts." The code alerts for the three abandon errors only.
import { describe, expect, it } from 'vitest';
import { DIRECT, drive, withSettler } from './settle-helpers';

const P = DIRECT();
const T = P.taker.hash;
const M = P.makers[0].hash;

const ROWS = [
  { name: 'Expired', args: [M] },
  { name: 'Overfill', args: [M] },
  { name: 'PartyRefused', args: [T] },
];

describe('adversary R31: every order-dropping row of the 6.2 revert table that says "and alerts" records an alert', () => {
  for (const row of ROWS) {
    it(`${row.name} found in the simulation`, async () => {
      await withSettler(async (sql, r, mk) => {
        r.w.sim = () => ({ revert: { name: row.name, args: row.args } });
        // setup change (Codex R11, suspicion 4): an Overfill drop stands when the chain shows no valid remainder
        if (row.name === 'Overfill') r.w.orders.set(M, { filled: BigInt(P.makers[0].order.size), cancelled: false });
        await drive(mk(sql), DIRECT());
        // spec change (adversary R44): a simulated PartyRefused drop stands on the second sighting
        // spec change (adversary on 943ef9d): a simulated Overfill drop stands on the second sighting too
        if (row.name === 'PartyRefused' || row.name === 'Overfill') await drive(mk(sql), DIRECT());
        expect(r.outcomes.at(-1)!.body.dropped).toHaveLength(1); // the order is dropped, as the table says
        expect(r.alerts).not.toEqual([]); // and the table says "and alerts"
      });
    });
    it(`${row.name} found in a sent transaction`, async () => {
      await withSettler(async (sql, r, mk) => {
        r.w.onSend = () => ({ revert: { name: row.name, args: row.args } });
        if (row.name === 'Overfill') r.w.orders.set(M, { filled: BigInt(P.makers[0].order.size), cancelled: false }); // setup change (Codex R11, suspicion 4)
        await drive(mk(sql), DIRECT());
        expect(r.outcomes[0].body.dropped).toHaveLength(1);
        expect(r.alerts).not.toEqual([]);
      });
    });
  }
});
