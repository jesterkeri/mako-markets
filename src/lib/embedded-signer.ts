// The one place the app signs a sponsored Safe operation with the account's embedded signer.
//
// Every email account's Safe has a single owner: an embedded EOA the user never manages. That signer is a
// Privy embedded wallet (Magic until 2026-09; Joshua moved everyone to Privy on 2026-09-29, keeping Mako's own
// Safe4337 + Pimlico sponsorship and its server-side controls). A React bridge registers the wallet here once
// Privy has it ready; aa-client calls `signSafeOpHash`, which never needs to know which provider signs.
//
// The field is still called `magicEoa` across the codebase and the database (`users.magic_eoa`): it is the
// embedded signer's address, whatever provides it. Renaming it touches about 80 files and a migration.
//
// Signing (unchanged from the Magic signer): EIP-191 `personal_sign` over the 32-byte SafeOp hash, then
// `buildSafeOpEnvelope` prepends validAfter || validUntil and bumps v by 4, the Safe `eth_sign` envelope.

import { hashMessage, isAddress, recoverAddress, type Address, type Hex } from "viem";

import { buildSafeOpEnvelope, normalizeEcdsaV } from "./aa-signature";
import { assertExchangeRelease } from "./exchange-release-record";
import type { SafeSupport } from "./exchange-safe-support";
import {
  orderHash,
  orderTypedDataJson,
  recoverStrict,
  safeMessageHash,
  sameAddress,
  splitSignature,
  validateOrderFields,
  assertExpiryWindow,
  type OrderFields,
} from "./exchange-order";

export type Eip1193Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
};

interface Signer {
  address: Address;
  provider: Eip1193Provider;
}

interface Waiter {
  resolve(s: Signer): void;
  reject(e: Error): void;
}

let active: Signer | null = null;
/// Set when the bridge knows no signer is coming: the account's wallet is not in this sign-in ('missing'), or
/// Privy failed to hand it over ('unavailable').
let failure: "missing" | "unavailable" | null = null;
let waiters: Waiter[] = [];
/// Bumped by every sign-out. A signing operation remembers the value it started under and is cancelled if it
/// changes, so nothing started before a sign-out completes after it.
let signInGeneration = 0;
/// The last address registered. A different one is a signer change: like a sign-out, it cancels every operation
/// started under the old one (adversary on db8aea6: a signature from the old key came back after the bridge registered
/// another wallet). A provider refresh for the same address changes nothing.
let lastRegistered: string | null = null;

/// Called by the Privy bridge when the embedded wallet that owns this account is ready (and again if it
/// changes). The bridge registers only the wallet whose address is the account's signer.
export function registerEmbeddedSigner(
  address: Address,
  provider: Eip1193Provider,
): void {
  if (lastRegistered !== null && lastRegistered !== address.toLowerCase())
    signInGeneration += 1;
  lastRegistered = address.toLowerCase();
  active = { address, provider };
  failure = null;
  const ready = waiters;
  waiters = [];
  for (const w of ready) w.resolve(active);
}

/// Called on logout, or when the sign-in ends. Sign-out is the user's cancellation boundary (Codex T2.2 r3): an
/// operation waiting for the wallet is refused now rather than resumed by the next sign-in to the same
/// account, and one already being signed is refused when its signature returns. An operation started after
/// this waits for the next sign-in as usual.
export function clearEmbeddedSigner(): void {
  active = null;
  failure = null;
  signInGeneration += 1;
  // The next sign-in's first wallet is not a signer change (adversary on b5658b3: an operation started after A's
  // sign-out, waiting for B's wallet, was cancelled when B's wallet registered).
  lastRegistered = null;
  const pending = waiters;
  waiters = [];
  for (const w of pending) w.reject(new EmbeddedSignerCancelled());
}

/// Called by the bridge when Privy's wallets have loaded but none is the account's signer: signing fails at
/// once with a clear message instead of waiting for a wallet that will not come.
export function markEmbeddedSignerMissing(): void {
  fail("missing");
}

/// Called by the bridge when Privy lists the account's wallet but could not give us its provider (Codex T2.2
/// r2: this used to leave every signature waiting 15 seconds for a wallet that would not load).
export function markEmbeddedSignerUnavailable(): void {
  fail("unavailable");
}

function fail(kind: "missing" | "unavailable"): void {
  active = null;
  failure = kind;
  // The session has no usable signer now, as after a sign-out: a signature already being made with the key it had
  // is refused when it returns (adversary on 6f4ee05: the old key's order signature was handed back).
  signInGeneration += 1;
  lastRegistered = null;
  // A signature already waiting gets the same answer now, not a "still loading" timeout later.
  const pending = waiters;
  waiters = [];
  for (const w of pending) w.reject(failureError(kind));
}

function failureError(kind: "missing" | "unavailable"): Error {
  return kind === "missing"
    ? new EmbeddedSignerMissing()
    : new EmbeddedSignerUnavailable();
}

export class EmbeddedSignerMissing extends Error {
  constructor() {
    super(
      "The wallet that owns this account isn't available in this sign-in. Sign out and sign in again with the same email; if it keeps happening, contact support.",
    );
    this.name = "EmbeddedSignerMissing";
  }
}

/// Privy has the account's wallet but failed to load it (for example its iframe did not start). Reloading the
/// page mounts the bridge again, which asks Privy again.
export class EmbeddedSignerUnavailable extends Error {
  constructor() {
    super(
      "Your wallet couldn't be loaded. Reload the page and try again; if it keeps happening, sign out and sign in again.",
    );
    this.name = "EmbeddedSignerUnavailable";
  }
}

/// The sign-in ended while this operation was waiting for the wallet or being signed.
export class EmbeddedSignerCancelled extends Error {
  constructor() {
    super(
      "Your sign-in changed before this could be signed, so it was cancelled. Please try again.",
    );
    this.name = "EmbeddedSignerCancelled";
  }
}

export class EmbeddedSignerNotReady extends Error {
  constructor() {
    super("Your wallet is still loading. Please try again in a moment.");
    this.name = "EmbeddedSignerNotReady";
  }
}

/// The wallet ready to sign is not this account's owner. Refused: a signature from any other key would be
/// rejected by the Safe anyway, and signing with the wrong wallet is how an account ends up confused about
/// which Safe it owns (Moray, 2026-07: "same email, 2 wallets").
export class EmbeddedSignerMismatch extends Error {
  constructor() {
    super(
      "The wallet signed in on this device is not the one that owns this account. Sign out and sign in again.",
    );
    this.name = "EmbeddedSignerMismatch";
  }
}

/// Privy loads the embedded wallet asynchronously after sign-in, so a first bet can arrive before it is ready.
const READY_TIMEOUT_MS = 15_000;

async function readySigner(): Promise<Signer> {
  if (active) return active;
  if (failure) throw failureError(failure);
  return new Promise<Signer>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters = waiters.filter((w) => w !== waiter);
      reject(new EmbeddedSignerNotReady());
    }, READY_TIMEOUT_MS);
    const waiter: Waiter = {
      resolve: (s) => {
        clearTimeout(timer);
        resolve(s);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    };
    waiters.push(waiter);
  });
}

export async function signSafeOpHash(args: {
  hash: Hex;
  magicEoa: Address;
  validAfter: bigint;
  validUntil: bigint;
}): Promise<Hex> {
  if (typeof window === "undefined") {
    throw new Error("signSafeOpHash() must only run in the browser.");
  }
  const generation = signInGeneration;
  const signer = await readySigner();
  if (signer.address.toLowerCase() !== args.magicEoa.toLowerCase())
    throw new EmbeddedSignerMismatch();

  const raw = await signer.provider
    .request({
      method: "personal_sign",
      params: [args.hash, signer.address.toLowerCase()],
    })
    .catch((e: unknown) => {
      // A wallet that errors because the user signed out meanwhile is a cancellation, not the wallet's own text
      // (adversary on 601be17).
      throw signInGeneration !== generation ? new EmbeddedSignerCancelled() : e;
    });
  if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
  if (typeof raw !== "string" || !raw.startsWith("0x")) {
    throw new Error(
      `signSafeOpHash: the wallet returned a non-hex signature: ${typeof raw}`,
    );
  }
  return buildSafeOpEnvelope({
    rawSignature: raw as Hex,
    validAfter: args.validAfter,
    validUntil: args.validUntil,
  });
}

/// An order signing request refused before or after the wallet was asked. `code` is stable for tests and copy.
export type OrderSigningRefusal =
  | "maker_not_safe"
  | "safe_invalid"
  | "safe_unsupported"
  | "safe_unchecked"
  | "registration_mismatch"
  | "wallet_chain_mismatch"
  | "bad_signature"
  | "order_signer_unread";

export class OrderSigningRefused extends Error {
  readonly code: OrderSigningRefusal;
  constructor(code: OrderSigningRefusal, message: string) {
    super(message);
    this.name = "OrderSigningRefused";
    this.code = code;
  }
}

/// The `orderSigner(safe)` read on chain, as the caller got it. No RPC runs in this module.
export type OrderSignerRead = { ok: true; value: Address } | { ok: false };

/// Decides the signing form (plan §8.1, registered form): registered only when `orderSigner(safe)` equals the embedded
/// EOA; any other value (none, revoked, another key) signs the Safe way, which stays valid. A failed read is a retry,
/// never a guess.
export function orderFormFor(args: {
  read: OrderSignerRead;
  magicEoa: Address;
}): "safe" | "registered" {
  if (!args.read.ok) {
    throw new OrderSigningRefused(
      "order_signer_unread",
      "Couldn't check your fast-signing setting. Please try again.",
    );
  }
  const zero = /^0x0{40}$/i.test(args.read.value);
  return !zero && sameAddress(args.read.value, args.magicEoa)
    ? "registered"
    : "safe";
}

/// Signs one order with the account's embedded wallet. Takes typed fields, never a hash: the hash is computed here
/// from fields the confirm sheet showed, so this cannot be handed a SafeOp hash to sign (plan §8.1).
///
/// `chainId` and `exchange` are what the caller believes it is signing for; both must equal the one release record
/// (no record, no signing), and the wallet's own eth_chainId must equal the record's chain. `support` is the result of
/// `precheckEmailSafe` for this Safe on this chain and must be `supported`. For form 'registered', `registeredSigner`
/// is the `orderSigner(safe)` value read on chain and must equal the embedded EOA.
/// The wallet's v as 27 or 28; any other answer is the documented refusal, not normalizeEcdsaV's internal error
/// (adversary on db8aea6).
function orderV(v: number): number {
  try {
    return normalizeEcdsaV(v);
  } catch {
    throw new OrderSigningRefused(
      "bad_signature",
      "The wallet returned an unusable signature.",
    );
  }
}

export async function signOrderForSafe(args: {
  order: OrderFields;
  safe: Address;
  magicEoa: Address;
  chainId: number;
  exchange: Address;
  support: SafeSupport;
  form: "safe" | "registered";
  registeredSigner?: Address;
}): Promise<Hex> {
  if (typeof window === "undefined") {
    throw new Error("signOrderForSafe() must only run in the browser.");
  }
  const generation = signInGeneration;
  // One copy of the fields, taken before any await: what is validated is what is hashed and signed.
  args = { ...args, order: { ...args.order } };
  // Everything that can be refused without a wallet is refused first.
  validateOrderFields(args.order);
  assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
  const release = assertExchangeRelease({
    chainId: args.chainId,
    exchange: args.exchange,
  });
  // isAddress also refuses a bad EIP-55 checksum spelling, which hashing the Safe message would throw on after the
  // wallet wait (adversary on 3fc130c; the same rule as `maker` in validateOrderFields).
  if (typeof args.safe !== "string" || !isAddress(args.safe)) {
    throw new OrderSigningRefused(
      "safe_invalid",
      "Your account's wallet address couldn't be read, so the order was not signed.",
    );
  }
  if (!sameAddress(args.order.maker, args.safe)) {
    throw new OrderSigningRefused(
      "maker_not_safe",
      "This order isn't for your account's wallet, so it was not signed.",
    );
  }
  const support = args.support;
  if (
    !support ||
    support.status !== "supported" ||
    !sameAddress(support.safe, args.safe) ||
    support.chainId !== release.chainId
  ) {
    throw new OrderSigningRefused(
      support && support.status === "unsupported"
        ? "safe_unsupported"
        : "safe_unchecked",
      support && support.status === "unsupported"
        ? "Your account's wallet can't trade on order books."
        : "Your account's wallet hasn't been checked yet. Please try again.",
    );
  }
  if (args.form !== "safe" && args.form !== "registered") {
    throw new OrderSigningRefused(
      "registration_mismatch",
      "Unknown signing form.",
    );
  }

  const signer = await readySigner();
  if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
  if (signer.address.toLowerCase() !== args.magicEoa.toLowerCase())
    throw new EmbeddedSignerMismatch();
  if (
    args.form === "registered" &&
    !(
      typeof args.registeredSigner === "string" &&
      sameAddress(args.registeredSigner, signer.address)
    )
  ) {
    throw new OrderSigningRefused(
      "registration_mismatch",
      "Fast signing isn't set up for this wallet, so the order was not signed.",
    );
  }

  // The wallet must be on the record's chain: its own answer, not the caller's.
  const walletChain = await signer.provider
    .request({ method: "eth_chainId" })
    .catch((e: unknown) => {
      // A wallet that errors because the user signed out meanwhile is a cancellation, not the wallet's own text
      // (adversary on 601be17).
      throw signInGeneration !== generation ? new EmbeddedSignerCancelled() : e;
    });
  if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
  if (
    typeof walletChain !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(walletChain) ||
    Number(BigInt(walletChain)) !== release.chainId
  ) {
    throw new OrderSigningRefused(
      "wallet_chain_mismatch",
      "Your wallet is on a different network. Switch network and try again.",
    );
  }

  // readySigner can wait up to 15 s for the wallet: the window is checked again right before the signature is asked
  // for, and again once it returns (adversary on 8314c94).
  assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
  const domain = { chainId: release.chainId, exchange: release.address };
  const hash = orderHash(args.order, domain);

  if (args.form === "registered") {
    const raw = await signer.provider
      .request({
        method: "eth_signTypedData_v4",
        params: [
          signer.address.toLowerCase(),
          orderTypedDataJson(args.order, domain),
        ],
      })
      .catch((e: unknown) => {
        // A wallet that errors because the user signed out meanwhile is a cancellation, not the wallet's own text
        // (adversary on 601be17).
        throw signInGeneration !== generation
          ? new EmbeddedSignerCancelled()
          : e;
      });
    if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
    const parts = splitSignature(raw);
    if (!parts)
      throw new OrderSigningRefused(
        "bad_signature",
        "The wallet returned an unusable signature.",
      );
    const canonical =
      `0x${parts.r.slice(2)}${parts.s.slice(2)}${orderV(parts.v).toString(16)}`.toLowerCase() as Hex;
    const who = await recoverStrict(hash, canonical);
    if (!who || !sameAddress(who, signer.address)) {
      throw new OrderSigningRefused(
        "bad_signature",
        "The wallet returned a signature that is not from your account.",
      );
    }
    assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
    // recoverStrict awaited: a sign-out in that window still cancels (adversary on b5658b3)
    if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
    return canonical;
  }

  const safeHash = safeMessageHash(hash, {
    chainId: release.chainId,
    safe: args.safe,
  });
  const raw = await signer.provider
    .request({
      method: "personal_sign",
      params: [safeHash, signer.address.toLowerCase()],
    })
    .catch((e: unknown) => {
      // A wallet that errors because the user signed out meanwhile is a cancellation, not the wallet's own text
      // (adversary on 601be17).
      throw signInGeneration !== generation ? new EmbeddedSignerCancelled() : e;
    });
  if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
  const parts = splitSignature(raw);
  if (!parts)
    throw new OrderSigningRefused(
      "bad_signature",
      "The wallet returned an unusable signature.",
    );
  const v = orderV(parts.v);
  let who: Address;
  try {
    who = await recoverAddress({
      hash: hashMessage({ raw: safeHash }),
      signature: { r: parts.r, s: parts.s, v: BigInt(v) },
    });
  } catch {
    throw new OrderSigningRefused(
      "bad_signature",
      "The wallet returned an unusable signature.",
    );
  }
  if (!sameAddress(who, signer.address)) {
    throw new OrderSigningRefused(
      "bad_signature",
      "The wallet returned a signature that is not from your account.",
    );
  }
  assertExpiryWindow(args.order, Math.floor(Date.now() / 1000));
  if (signInGeneration !== generation) throw new EmbeddedSignerCancelled();
  return `0x${parts.r.slice(2)}${parts.s.slice(2)}${(v + 4).toString(16)}`.toLowerCase() as Hex;
}
