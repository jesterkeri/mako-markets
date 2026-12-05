// The reviewed Mako Market order-book exchange deployment (OFFCHAIN_MATCHING_PLAN §8.1 step 1, [r29]; the shape of
// mako-release-record.ts). Every signing path for an order asserts the chain id and exchange address against this
// list before it asks any wallet for a signature. The record, not a literal and not an environment variable, decides
// the chain.
//
// Each entry is a reviewed code change written after the deployment; `pnpm verify:exchange-release` checks its
// `chainId`, `deployTx`, `deployBlock` and `runtimeCodeHash` against the chain. With no entry for a chain, every
// signing path refuses.
// Imports nothing, so the signing modules and the verify script can all read it.

export type ExchangeRelease = {
  chainId: number;
  address: `0x${string}`; // EIP-55
  deployBlock: number;
  deployTx: `0x${string}`;
  sourceCommit: string; // the contracts repo, a pointer for reviewers, not machine-checked
  runtimeCodeHash: `0x${string}`; // keccak256 of eth_getCode(address)
};

export const EXCHANGE_RELEASES: readonly ExchangeRelease[] = [
  // Monad testnet, 2026-12-05 (owner's go). Admin, resolver and TREASURY = 0x2760a44a6b3c7147F4179672D07adcB6c0f214D7,
  // a fresh testnet-only key; no operator enabled. Proven by mako-contracts DeployExchangeV1.verifyDeployment.
  {
    chainId: 10143,
    address: '0x21e78f7709dB3cC65D241E9Bd1B726Ca7edE6F59',
    deployBlock: 85569678,
    deployTx: '0x3761678d64d2b2106e6e8c67f4c95af851332912fa00e421fd1ca02238a21314',
    sourceCommit: 'mako-contracts 3ca02b0 (feat/deploy-exchange-v1)',
    runtimeCodeHash: '0x4d4dbd1b48382d32d6d31abb7700fdd783ca5196bd872ea297fbb1d34fe15d6d',
  },
];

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
/// all refuses; so does a record for another chain, or another address on the right chain.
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
