// The reviewed Mako Market order-book exchange deployment (OFFCHAIN_MATCHING_PLAN §8.1 step 1, [r29]; the shape of
// mako-release-record.ts). Every signing path for an order asserts the chain id and exchange address against this
// list before it asks any wallet for a signature. The record, not a literal and not an environment variable, decides
// the chain.
//
// The exchange (MakoOutcomeExchangeV1) is NOT deployed yet, so this list is EMPTY and every signing path refuses with
// `no_record`. Adding an entry is a reviewed code change written after the deployment, and `pnpm
// verify:exchange-release` then checks `chainId`, `deployTx`, `deployBlock` and `runtimeCodeHash` against the chain.
// Imports nothing, so the signing modules and the verify script can all read it.

export type ExchangeRelease = {
  chainId: number;
  address: `0x${string}`; // EIP-55
  deployBlock: number;
  deployTx: `0x${string}`;
  sourceCommit: string; // the contracts repo, a pointer for reviewers, not machine-checked
  runtimeCodeHash: `0x${string}`; // keccak256 of eth_getCode(address)
};

export const EXCHANGE_RELEASES: readonly ExchangeRelease[] = [];

/// Test seam: vitest injects a record for chain 10143 here. It refuses to run outside a test process, so no build can
/// swap its own record in; the committed list above is the only list a real build reads.
let testReleases: readonly ExchangeRelease[] | null = null;
export function setExchangeReleasesForTest(releases: readonly ExchangeRelease[] | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setExchangeReleasesForTest is for tests only.');
  testReleases = releases;
}

export type ExchangeReleaseFailure = 'no_record' | 'wrong_chain' | 'wrong_exchange';

export class ExchangeReleaseError extends Error {
  readonly code: ExchangeReleaseFailure;
  constructor(code: ExchangeReleaseFailure, message: string) {
    super(message);
    this.name = 'ExchangeReleaseError';
    this.code = code;
  }
}

/// The one release the app was built for. Throws unless `chainId` and `exchange` equal an entry exactly. No record at
/// all (today's state) refuses; so does a record for another chain, or another address on the right chain.
/// Every exchange address the record names (any chain), for the USDC send block list (protocol-recipients.ts): USDC
/// sent to the exchange outside deposit() cannot be returned.
export function exchangeReleaseAddresses(): string[] {
  return (testReleases ?? EXCHANGE_RELEASES).map((r) => r.address);
}

export function assertExchangeRelease(args: { chainId: unknown; exchange: unknown }): ExchangeRelease {
  const releases = testReleases ?? EXCHANGE_RELEASES;
  if (releases.length === 0) {
    throw new ExchangeReleaseError('no_record', 'Trading on Mako Market order books is not available in this build yet.');
  }
  const onChain = typeof args.chainId === 'number' ? releases.filter((r) => r.chainId === args.chainId) : [];
  if (onChain.length === 0) {
    throw new ExchangeReleaseError('wrong_chain', 'Your wallet is on a network this order book does not run on. Switch network and try again.');
  }
  // Every reviewed record on the chain counts (a redeploy may keep the old exchange's record beside the new one).
  const release = typeof args.exchange === 'string' ? onChain.find((r) => r.address.toLowerCase() === (args.exchange as string).toLowerCase()) : undefined;
  if (!release) {
    throw new ExchangeReleaseError('wrong_exchange', 'This order is for an exchange this build does not trust, so it was not signed.');
  }
  return release;
}
