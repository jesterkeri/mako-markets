// ----------------------------------------------------------------------------
// verify-exchange-release.mts  (`pnpm verify:exchange-release`)
//
// Proves every reviewed order-book exchange record in src/lib/exchange-release-record.ts against the chain itself
// (OFFCHAIN_MATCHING_PLAN §8.1), the way verify-mako-release.mts does for the pools contract. Read-only: no key, no
// transaction, the RPC URL is never printed. For each record it checks eth_chainId, the deploy receipt (status,
// contractAddress, blockNumber) and keccak256(eth_getCode). With NO record (today: the exchange is not deployed) it
// says so and exits 0 without any network call: every order-signing path refuses until a record exists.
// RPC: MONAD_RPC_URL if set in the shell, else the chain default (src/lib/chain.ts).
// ----------------------------------------------------------------------------

import { createRequire } from 'node:module';
import { createPublicClient, getAddress, http, keccak256, type Hex } from 'viem';
import type * as ChainModule from '../src/lib/chain';
import type * as RecordModule from '../src/lib/exchange-release-record';

const require = createRequire(import.meta.url);
const { monadTestnet } = require('../src/lib/chain') as typeof ChainModule;
const { EXCHANGE_RELEASES } = require('../src/lib/exchange-release-record') as typeof RecordModule;

const rpcUrl = process.env.MONAD_RPC_URL?.trim() || monadTestnet.rpcUrls.default.http[0];
const rpcLabel = process.env.MONAD_RPC_URL?.trim() ? 'MONAD_RPC_URL (not printed)' : rpcUrl;

async function main(): Promise<number> {
  if (EXCHANGE_RELEASES.length === 0) {
    console.log('No exchange release record in src/lib/exchange-release-record.ts: nothing to verify.');
    console.log('Every order-signing path refuses (no_record) until a reviewed record is committed.');
    return 0;
  }
  const client = createPublicClient({ transport: http(rpcUrl) });
  let failed = 0;
  const check = (label: string, measured: string, expected: string) => {
    const ok = measured === expected;
    if (!ok) failed++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}: measured ${measured}${ok ? '' : `, record says ${expected}`}`);
  };

  console.log(`RPC: ${rpcLabel}`);
  const chainId = await client.getChainId();
  for (const r of EXCHANGE_RELEASES) {
    console.log(`\n${r.address} (chain ${r.chainId}, source commit ${r.sourceCommit}, not machine-checked)`);
    check('eth_chainId', String(chainId), String(r.chainId));
    check('address is its own EIP-55 form', getAddress(r.address), r.address);
    const receipt = await client.getTransactionReceipt({ hash: r.deployTx });
    check('deployTx status', receipt.status, 'success');
    check('deployTx contractAddress', receipt.contractAddress ? getAddress(receipt.contractAddress) : 'none', r.address);
    check('deployTx blockNumber', receipt.blockNumber.toString(), String(r.deployBlock));
    const code = (await client.getCode({ address: r.address })) as Hex | undefined;
    check('keccak256(eth_getCode)', code && code !== '0x' ? keccak256(code) : 'no code', r.runtimeCodeHash);
  }
  console.log(failed === 0 ? `\nPASS: ${EXCHANGE_RELEASES.length} record(s) match the chain.` : `\nFAIL: ${failed} check(s) did not match.`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`FAIL: could not read the chain: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
