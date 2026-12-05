'use client';

// The wallet-account order signer (OFFCHAIN_MATCHING_PLAN §8.2): the one module that signs an order with a connected
// wallet through wagmi's `useSignTypedData`. Before signing it asserts the connected chain id and the exchange
// address against the exchange release record (no record, no signing) and reads `eth_getCode` for the connected
// address (§4.6): no code, or an EIP-7702 delegation (`0xef0100`), may sign; any other code is not a supported wallet
// and gets copy C7. A failed code read is a retry, never a sign permission. `signOrderForWallet` is the pure core
// (injected code read and signer, so tests need no network); `useWalletOrderSigner` wires it to wagmi.

import { useCallback } from 'react';
import { useAccount, useConfig, usePublicClient, useSignTypedData } from 'wagmi';
import { getAccount, watchAccount } from 'wagmi/actions';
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

export type WalletSigningRefusal =
  | 'not_connected'
  | 'maker_not_wallet'
  | 'unsupported_wallet'
  | 'code_read_failed'
  | 'bad_signature'
  | 'connection_changed';

export class WalletOrderRefused extends Error {
  /// `unsupported_wallet` is copy C7; `code_read_failed` is the retry state; `connection_changed` means the wallet was
  /// disconnected or switched account or chain while the order was being signed, so nothing was handed back.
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
  /// The connection as it is NOW (not as it was when the call began): read after every await, so a disconnect or an
  /// account or chain switch during the code read or the wallet prompt never hands back a signature for the old one
  /// (Codex ORDER_SIGNING R1 F2).
  current: () => { account: Address | undefined; chainId: number | undefined };
  /// Subscribes to every connection change (account, chain, connection status) for the length of the call and
  /// returns the unsubscribe. Any change at all voids the request, even one that comes back to the same account and
  /// chain before a checkpoint (Codex ORDER_SIGNING R2 F2: A -> B -> A during the prompt returned A's signature).
  watch: (onChange: () => void) => () => void;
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

  const account = args.account;
  const chainId = release.chainId; // equal to the connected chain: assertExchangeRelease refused any other
  // Subscribed before the first await, so no change between here and the end of the call is missed.
  let moved = false;
  const unwatch = args.watch(() => {
    moved = true;
  });
  const changed = () => {
    const now = args.current();
    return moved || !now.account || !sameAddress(now.account, account) || now.chainId !== chainId;
  };
  try {
    const signature = await signWatched(args, account, release, changed);
    // A change delivered after signWatched's last check, before this continuation, is caught here (Codex R3 F1).
    if (changed()) throw new WalletOrderRefused('connection_changed', 'Your wallet changed while signing, so the order was not placed.');
    return signature;
  } finally {
    unwatch();
  }
}

async function signWatched(
  args: Parameters<typeof signOrderForWallet>[0],
  account: Address,
  release: ReturnType<typeof assertExchangeRelease>,
  changed: () => boolean,
): Promise<Hex> {
  const refuseIfChanged = () => {
    if (changed()) throw new WalletOrderRefused('connection_changed', 'Your wallet changed while signing, so the order was not placed.');
  };

  let code: string;
  try {
    const read = await args.readCode(account);
    code = read === undefined ? '0x' : (read as string);
  } catch {
    refuseIfChanged();
    throw new WalletOrderRefused('code_read_failed', "Couldn't check your wallet. Please try again.");
  }
  refuseIfChanged();
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(code)) {
    throw new WalletOrderRefused('code_read_failed', "Couldn't check your wallet. Please try again.");
  }
  if (classifyWalletCode(code) === 'contract') {
    throw new WalletOrderRefused('unsupported_wallet', "This kind of wallet can't trade on order books yet.");
  }

  const domain = { chainId: release.chainId, exchange: release.address };
  let signature: Hex;
  try {
    signature = await args.signTypedData({
      domain: exchangeDomain(domain),
      types: ORDER_TYPES,
      primaryType: 'Order',
      message: orderMessage(args.order),
    });
  } catch (e) {
    // A wallet that errors because the user switched or disconnected meanwhile reports the switch, not its own text.
    refuseIfChanged();
    throw e;
  }
  refuseIfChanged();
  // A 7702 wallet whose typed-data signature is not plain ECDSA (step 1) would be refused by the contract: refuse it
  // here, with the contract's own rules, before the order is sent anywhere.
  const who = await recoverStrict(orderHash(args.order, domain), signature);
  refuseIfChanged();
  if (!who || !sameAddress(who, account)) {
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
  const config = useConfig();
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
        // wagmi's store, read live: the values above are this render's and go stale while the call awaits.
        current: () => {
          const now = getAccount(config);
          return { account: now.address, chainId: now.chainId };
        },
        // wagmi fires this on any change to the account state (address, chain, status, connector).
        watch: (onChange) => watchAccount(config, { onChange: () => onChange() }),
      }),
    [address, chainId, client, signTypedDataAsync, config],
  );
}
