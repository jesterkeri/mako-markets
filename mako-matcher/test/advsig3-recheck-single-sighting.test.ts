// Adversary advsig3. The settler drops on state a lagging node can show wrongly only on a second sighting
// (src/settle.ts secondSighting, adversary R44/R46: "a wallet is lost only on a second sighting", a simulated
// BadSignature, PartyRefused, InsufficientCash are likewise confirmed). The tick's signer re-check (src/signers.ts)
// drops an order on the FIRST read that says it is invalid, from `eth_call ... latest` and `eth_getCode ... latest`
// that a provider fronting several nodes can answer from a node that has not seen the registration (or the Safe's
// deployment) yet. A dropped order is gone for good: the user must sign again.
// Plan: §6.2 "Cancels made on chain" ("The current state decides"), §4.5 (a registered key's orders stay valid while it
// is registered and an owner), and the goal "a valid, live order signed by a currently registered signer ... dropped,
// including because one node answered from an older block or did not know a registration yet".
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeFunctionResult } from 'viem';
import { EXCHANGE_ABI } from '../src/abi';
import { fresh, type Harness } from './harness';
import { ids, OWNER, regAccount, ZERO } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

const FALSE = encodeFunctionResult({ abi: EXCHANGE_ABI, functionName: 'isValidOrderSignature', result: false } as never);

describe('advsig3: one stale answer must not drop a valid registered order', () => {
  it('control: a genuine revoke is dropped within a few ticks', async () => {
    const a = await regAccount(h, 1);
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, ZERO, 5005n);
    for (let i = 0; i < 3; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect(await ids(h)).toEqual([]);
  });

  it('the account re-registers its (unchanged) owner at block 5005; a node that has not seen it answers false once; the order stays', async () => {
    const a = await regAccount(h, 1);
    // The state is valid: the owner is registered and an owner. The log node and the answering node differ.
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, OWNER, 5005n);
    let stale = 1;
    h.w.override = (name) => (name === 'isValidOrderSignature' && stale-- > 0 ? FALSE : null);
    await h.tick();
    expect(await ids(h), 'a valid, registered, live order was dropped on one stale read').toEqual([a.hash]);
    // the next ticks see the true state: still valid
    h.w.override = null;
    h.w.nowMs += 10_000;
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]);
  });

  it('a node before the Safe\'s deployment answers no code once; the order stays', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5010n;
    h.w.logSigner(a.order.maker, OWNER, 5005n);
    let stale = 1;
    h.w.hooks = async (method, params) => (method === 'eth_getCode' && String(params[0]).toLowerCase() === a.order.maker && stale-- > 0 ? { result: '0x' } : null);
    await h.tick();
    expect(await ids(h), 'a valid order of a deployed Safe was dropped as "bad signature" on one stale eth_getCode').toEqual([a.hash]);
  });
});
