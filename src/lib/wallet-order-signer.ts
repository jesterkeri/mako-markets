'use client';

// The wallet-account order signer (OFFCHAIN_MATCHING_PLAN §8.2): the one module that signs an order with a connected
// wallet through wagmi's `useSignTypedData`. Before signing it asserts the connected chain id and the exchange
// address against the exchange release record (no record, no signing) and reads `eth_getCode` for the connected
// address (§4.6): no code, or an EIP-7702 delegation (`0xef0100`), may sign; any other code is not a supported wallet
// and gets copy C7. A failed code read is a retry, never a sign permission. `signOrderForWallet` is the pure core
// (injected code read and signer, so tests need no network); `useWalletOrderSigner` wires it to wagmi.

import { useCallback } from 'react';
import { useAccount, usePublicClient, useSignTypedData } from 'wagmi';
import type { Address, Hex } from 'viem';

import { assertExchangeRelease } from './exchange-release-record';
import {
  exchangeDomain,
  orderHash,
  orderMessage,
  ORDER_TYPES,
  recoverStrict,
  sameAddress,
  validateOrderFields,
  assertExpiryWindow,
  type OrderFields,
} from './exchange-order';

export type WalletSigningRefusal = 'not_connected' | 'maker_not_wallet' | 'unsupported_wallet' | 'code_read_failed' | 'bad_signature';

export class WalletOrderRefused extends Error {
  /// `unsupported_wallet` is copy C7; `code_read_failed` is the retry state.
  readonly code: WalletSigningRefusal;
  constructor(code: WalletSigningRefusal, message: string) {
    super(message);
    this.name = 'WalletOrderRefused';
    this.code = code;
  }
}

export type WalletCodeKind = 'none' | 'delegation' | 'contract';

/// EIP-3541 forbids a deployed contract from starting with 0xef, so the prefix alone marks a 7702 delegation.
export function classifyWalletCode(code: string): WalletCodeKind {
  const c = code.toLowerCase();
  if (c === '0x' || c === '') return 'none';
  if (c.startsWith('0xef0100')) return 'delegation';
  return 'contract';
}

export type TypedDataRequest = {
  domain: ReturnType<typeof exchangeDomain>;
  types: typeof ORDER_TYPES;
  primaryType: 'Order';
  message: ReturnType<typeof orderMessage>;
};

export async function signOrderForWallet(args: {
  order: OrderFields;
  /// The chain the wallet is on right now (wagmi's account chain id), undefined when unknown.
  chainId: number | undefined;
  exchange: Address;
  account: Address | undefined;
  /// '0x' (or undefined) means no code. A throw means the read failed.
  readCode: (address: Address) => Promise<string | null | undefined>;
  signTypedData: (request: TypedDataRequest) => Promise<Hex>;
}): Promise<Hex> {
  // One copy of the fields, taken before any await: what is validated is what is hashed and signed.
  args = { ...args, order: { ...args.order } };
  validateOrderFields(args.order);
  assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
  // A disconnected wallet has no chain either: say "connect", not "switch network" (adversary on 8314c94).
  if (!args.account) throw new WalletOrderRefused('not_connected', 'Connect your wallet to place an order.');
  const release = assertExchangeRelease({ chainId: args.chainId, exchange: args.exchange });
  if (!sameAddress(args.order.maker, args.account)) {
    throw new WalletOrderRefused('maker_not_wallet', "This order isn't for the connected wallet, so it was not signed.");
  }

  let code: string;
  try {
    const read = await args.readCode(args.account);
    code = read === undefined ? '0x' : (read as string);
  } catch {
    throw new WalletOrderRefused('code_read_failed', "Couldn't check your wallet. Please try again.");
  }
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(code)) {
    throw new WalletOrderRefused('code_read_failed', "Couldn't check your wallet. Please try again.");
  }
  if (classifyWalletCode(code) === 'contract') {
    throw new WalletOrderRefused('unsupported_wallet', "This kind of wallet can't trade on order books yet.");
  }

  const domain = { chainId: release.chainId, exchange: release.address };
  const signature = await args.signTypedData({
    domain: exchangeDomain(domain),
    types: ORDER_TYPES,
    primaryType: 'Order',
    message: orderMessage(args.order),
  });
  // A 7702 wallet whose typed-data signature is not plain ECDSA (step 1) would be refused by the contract: refuse it
  // here, with the contract's own rules, before the order is sent anywhere.
  const who = await recoverStrict(orderHash(args.order, domain), signature);
  if (!who || !sameAddress(who, args.account)) {
    throw new WalletOrderRefused('bad_signature', "This wallet's signature can't be used on order books.");
  }
  // The wallet prompt can stay open for minutes: an order that expired meanwhile is never handed back (adversary on
  // 8314c94).
  assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
  return signature.toLowerCase() as Hex;
}

export function useWalletOrderSigner() {
  const { address, chainId } = useAccount();
  const client = usePublicClient({ chainId });
  const { signTypedDataAsync } = useSignTypedData();
  return useCallback(
    (order: OrderFields, exchange: Address) =>
      signOrderForWallet({
        order,
        chainId,
        exchange,
        account: address,
        readCode: async (a) => {
          if (!client) throw new Error('no client');
          return client.getCode({ address: a });
        },
        signTypedData: (req) => signTypedDataAsync({ account: address, ...req }),
      }),
    [address, chainId, client, signTypedDataAsync],
  );
}
