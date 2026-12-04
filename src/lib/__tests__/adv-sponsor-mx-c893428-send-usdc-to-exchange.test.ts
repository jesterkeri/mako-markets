// Adversary on c893428 (sponsor slice 3b). USDC transferred to the exchange contract is not credited to any account
// (only deposit() credits cash) and the exchange has no function that returns stray USDC, so it is lost for good.
// protocol-recipients.ts says the sponsored send_usdc path never reaches "Mako Market's own contracts" and that one
// list serves the server validator (sponsor time and send time) and the /wallet form. The exchange is a Mako Market
// contract named by its release record; once the record is filled, a gas-free USDC send to it must be refused like a
// send to MAKO, PM or Rounds.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';

vi.mock('server-only', () => ({}));

import { assertSendUsdcCall, assertSponsoredCallData, NotAllowedError } from '../aa-call-allowlist';
import { MONAD_TESTNET_ID } from '../chain';
import { setExchangeReleasesForTest } from '../exchange-release-record';
import { isProtocolRecipient } from '../protocol-recipients';
import { encodeSingleExecuteUserOpCallData } from '../user-op';
import { USDC_ADDRESS } from '../usdc';

const EXCHANGE = '0xe8c0000000000000000000000000000000000001' as Address;
const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const transfer = (to: Address, amount: bigint): Hex =>
  encodeFunctionData({
    abi: [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ name: '', type: 'bool' }] }] as const,
    functionName: 'transfer',
    args: [to, amount],
  });

beforeEach(() => {
  setExchangeReleasesForTest([{ chainId: MONAD_TESTNET_ID, address: EXCHANGE, deployBlock: 1, deployTx: `0x${'11'.repeat(32)}` as Hex, sourceCommit: 't', runtimeCodeHash: `0x${'22'.repeat(32)}` as Hex }]);
});
afterEach(() => setExchangeReleasesForTest(null));

describe('a gas-free USDC send to the exchange named by the release record', () => {
  it('is on the protocol-recipient list', () => {
    expect(isProtocolRecipient(EXCHANGE)).toBe(true);
  });

  it('is refused at sponsor time (kind send_usdc)', () => {
    expect(() => assertSendUsdcCall({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, call: { to: USDC_ADDRESS, value: 0n, data: transfer(EXCHANGE, 1_000_000n) } })).toThrowError(
      expect.objectContaining({ reason: 'bad_send_recipient' }),
    );
  });

  it('is refused again at send time', async () => {
    const callData = encodeSingleExecuteUserOpCallData({ to: USDC_ADDRESS, value: 0n, data: transfer(EXCHANGE, 1_000_000n) });
    const err = await assertSponsoredCallData({ chainId: MONAD_TESTNET_ID, safeAddress: SAFE, callData }).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(NotAllowedError);
    expect((err as NotAllowedError).reason).toBe('bad_send_recipient');
  });
});
