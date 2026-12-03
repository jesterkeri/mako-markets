// Adversary R46: the premise of R43 and R44 (the node that answers debug_traceCall is behind the latest block, as one
// node of a load-balanced provider can be), for the one state-dependent row they left alone: BadSignature.
// A Mako email Safe is counterfactual: its first sponsored operation deploys it, and a user signs an order right after.
// Every read at the latest block (intake's isValidOrderSignature, the settler's own getCode and storage re-check) sees
// the deployed Safe; the lagging node runs the simulation at block B - 1, where the address has no code, so the
// exchange returns false for its signature and the call reverts BadSignature(<its hash>). The pair in the call equals
// the stored record, so the settler "blames the maker": drops the order with reason bad_signature, and the market
// deletes it. The chain says the order is live and its signature valid, and the next simulation (an up-to-date node)
// would have settled it. R44 made InsufficientCash, InsufficientShares, PositionCap and PartyRefused in a simulation
// stand only on a second simulation of the same revert for the same order; BadSignature drops on one.
import { describe, expect, it } from 'vitest';
import { drive, SAFE_MATCH, withSettler } from './settle-helpers';
import { type Rig } from './settle-world';
import { V } from './vectors';

function safes(r: Rig) {
  r.w.addSafe(V.safes.safeTaker.address, V.safes.safeTaker.ownerAddress);
  r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
}

describe('adversary R46: one lagging simulation must not delete a validly signed order', () => {
  it('control: with an up-to-date node the Safe match settles', async () => {
    await withSettler(async (sql, r, mk) => {
      safes(r);
      await drive(mk(sql), SAFE_MATCH(), 4);
      expect(r.w.sent).toHaveLength(1);
    });
  });

  it('BadSignature from the first simulation only (a node before the Safe was deployed) does not drop the maker', async () => {
    await withSettler(async (sql, r, mk) => {
      safes(r);
      const p = SAFE_MATCH();
      let lagging = true;
      r.w.sim = () => {
        if (lagging) {
          lagging = false;
          return { revert: { name: 'BadSignature', args: [p.makers[0].hash] } };
        }
        return {};
      };
      const s = mk(sql);
      await drive(s, p, 6);
      const dropped = r.outcomes.flatMap((o) => o.body.dropped ?? []);
      expect(dropped).toEqual([]);
    });
  });

  // the same node, asked earlier: the settler's re-check of every contract party (plan 4.6) reads eth_getCode at "latest"
  // and drops the order as unsupported_wallet, uncounted and for good, when the node answers before the deployment
  it('a first eth_getCode answered by a node before the Safe was deployed does not drop the maker either', async () => {
    await withSettler(async (sql, r, mk) => {
      safes(r);
      const p = SAFE_MATCH();
      const maker = p.makers[0].order.maker.toLowerCase();
      let lagging = true;
      const orig = r.w.hooks!;
      r.w.hooks = async (m, params) => {
        if (m === 'eth_getCode' && lagging && String(params[0]).toLowerCase() === maker) {
          lagging = false;
          return { result: '0x' };
        }
        return orig(m, params);
      };
      await drive(mk(sql), p, 6);
      const dropped = r.outcomes.flatMap((o) => o.body.dropped ?? []);
      expect(dropped).toEqual([]);
    });
  });
});
