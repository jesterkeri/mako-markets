# mako-matcher

The off-chain order matcher for Mako Market's own markets: a Cloudflare Worker with one Durable Object per market.
Design: `.claude/design/OFFCHAIN_MATCHING_PLAN.md` r31 draft 7 (slice 2). It talks to `MakoOutcomeExchangeV1`
(`mako-contracts` main at `2dc34f5`, which carries the registered order signer; branch history `feat/exchange-order-signer`).

**Status: phases A and B built. Nothing is deployed, no key is funded, no user trades.** With `K`, the funder
address and the operator key unset (as committed) the settler sends nothing.

## What is built (phases A and B)

- **Order model** (`src/order.ts`): the plan 4.1 typed data, the order hash, and local signature recovery with
  exactly the contract's step-1 rules (65 bytes, low `s`, `v` 27 or 28). viem's own recovery is more lenient, so it
  is only called after those checks.
- **Routing and market identity** (`src/index.ts`, `src/routing.ts`, `src/market.ts`): market ids are canonical
  decimal; `env.MARKET.idFromName(<id>)` is the only way to reach a market; the market id is stored on the first
  request only after `idFromName(id)` equals the object's own id; a later request naming another market is refused
  and alerted.
- **Intake** (`src/intake.ts`): plan 6.2 "Place an order", with stable refusal codes (below). One multicall reads the
  market, the nonce, the order's own state and the maker's cash or shares. The final checks (cap, reservations,
  duplicate) and the insert happen in one synchronous block, so two orders in flight cannot both pass.
- **Supported wallets** (`src/wallets.ts`): plan 4.6, known code only. A signature that does not recover its maker
  is accepted only from a Mako email Safe (code hash, singleton slot and fallback-handler slot read with
  `eth_getCode` and `eth_getStorageAt`), signing 65 bytes with `v` 31 or 32 or, by the registered path below, the
  owner key's plain 65 bytes, then checked by the exchange's own `isValidOrderSignature` with a 1,000,000 gas
  allowance.
- **Registered order signer** (plan 4.5, `src/intake.ts` `planSignature`, `src/signers.ts`): a signature that recovers
  a key other than the maker (contract rules: 65 bytes, low `s`, `v` 27 or 28) for a supported Safe is decided by the
  exchange's own check (registry read and bounded `isOwner`, nothing falls through to EIP-1271), so a stale or revoked
  key, a key that is no longer an owner and a key-recovering signature that needs EIP-1271 are all `bad_signature`.
  The log cursor starts at the block read before that check. Every tick reads `OrderSignerSet` beside the cancel and
  nonce logs; each named account that has a resting order is queued (meta `signer_pending`) and at most
  `SIGNER_ACCOUNTS_PER_TICK` (5) queued accounts are re-checked per tick, once each, against the latest block (never
  the log's `signer`): intake's plan, then one multicall of the exchange's check for its orders. A failing order goes
  through `cancelOrder` (an order in flight is flagged and goes at release) only on its second sighting, on a later
  tick (meta `signer_fail:<hash>`, value `<ms>:<booking seq>`, aged out after `SIM_CONFIRM_MS`, the settler's rule; a sighting and a result belong to one booking, so a booking replaced by the same signed order meanwhile is never cancelled by, or counted against by, an older look; a passing order's marker is cleared even when another order of the account errored), so one answer from a node that
  has not seen a registration or a Safe deployment yet drops nothing; a node lagging across both looks still drops. A
  check that errors keeps the order and queues the account again behind the others, with one `signer_recheck_failed`
  alert per episode. The per-tick cancel sweep also queues every swept account with a registered or Safe-form order
  that was not re-checked in the last 10 minutes (`SIGNER_SWEEP_RECHECK_MS`), so a revoke whose log a lagging log node
  never showed is still caught, without re-reading five accounts every tick. Those go to a second queue (meta
  `signer_sweep`) that gets the slots the first leaves and always at least one a tick, so a logged change never waits behind the sweep
  and a flood of logged changes never starves it; an account
  with a first sighting is looked at again on the very next tick (front of the first queue), but at most once in a row
  (one fronted last tick that shows another first sighting goes to the back, so accounts flipping their key cannot hold
  the front), an errored one goes to the back. Counted against no one. The settler takes a registered party's
  `isOwner` frame as its check frame (allowlist check and out-of-gas blame, plan 6.2).
- **Book and matching** (`src/book.ts`, `src/match.ts`): one SQLite row per order and signature; price-time
  priority; self-trade skipping; direct, mint and merge proposals with the per-kind fill rule. It never proposes a
  mint or merge whose maker prices sum above 100, a match across markets, a party in the contract's refused roles
  (read from the contract), or more than 10 makers.
- **Hand-off** (`src/market.ts`): a proposal goes to the settler only through `env.SETTLER.idFromName("settler")`.
  At most one hand-off per pass; the later order of a crossing pair is the taker, so a trade is at the resting
  price; orders in an accepted proposal are marked in flight (in SQLite) until the settler reports.
- **Cancels and expiry**: `DELETE /market/:id/orders/:hash` with the shared secret in `x-matcher-secret`; on every
  alarm tick `Cancelled` and `NonceIncremented` logs are read (100-block chunks, at most 5 per tick) and the affected
  orders dropped; because a load-balanced node can answer the log read without the newest blocks, every tick also
  reads the cancelled flag and maker nonce of 125 booked orders (one multicall), rotating through the book, and drops
  what the logs missed (a full book within 8 ticks); expired orders are dropped, and every order once the market's trading close has passed. A hash
  cancelled off chain is refused at intake (`order_cancelled`) until the order would expire (10 minutes for a hash
  that was not on the book), so a re-sent copy is never booked again.
- **Book feed**: `GET /book/:id`, aggregated price levels only, from a Cache API copy at most 2 seconds old.
- **Vendored inputs** (`data/`, `scripts/vendor.mjs`): the exchange ABI, `order-abi.json` and the Safe v1.4.1
  factory code, each with a sha256 sidecar; `--check` fails on drift from the `mako-contracts` checkout at the
  recorded commit. `SafeProxy.runtime.hex` is derived (how, in `scripts/vendor.mjs`).
- **The settler** (`src/settle.ts` logic, `src/settler.ts` the one module with the key): one proposal and one
  transaction at a time. It builds `matchOrders` from the records only, re-checks every contract party's Safe slots,
  simulates with `debug_traceCall` and checks each party's check frame against the allowlist, takes the gas limit
  from `eth_estimateGas` x 1.10 (ceiling 4,026,000), sends type 2 at twice the base fee, writes the send log before
  broadcasting, keeps the daily count and MON counters by UTC day (K from `[vars]`, C from the funder `cap()` at the
  start of each UTC day), holds when the wallet is short, reads a sent revert from the mined transaction's trace,
  applies the whole plan 6.2 revert table (BadSignature by byte comparison; out of gas by rules 1 to 5, rule 4 only
  with `GATE_GT_PASSED = "true"`), refuses accounts at N = 1 / N = 3, recovers from a crash without a second send,
  and waits for the old key's transaction after a key change. Its outcomes go to the market objects through an
  outbox that is retried until delivered.
- **Real-node test** (`integration/`, `pnpm test:integration`): the settler's own code against anvil in Monad mode
  with the exchange deployed from the `mako-contracts` checkout (the real Safe v1.4.1 code and the vectors' own
  Safes for the registered-signer cases); skips, saying why, when anvil or the checkout is
  missing. CI does not run it.
- `RUNBOOK.md`: plan 6.5, copied verbatim.

## HTTP surface

| Route | Does |
|---|---|
| `POST /market/:id/orders` | body `{ order: {...}, signature }`; large integers are canonical decimal strings |
| `DELETE /market/:id/orders/:hash` | off-chain cancel; `x-matcher-secret`; 503 with no secret configured |
| `GET /book/:id` | the feed |
| `POST /market/:id/restart` | a person restarts a market the settler stopped; `x-matcher-secret` |

Refusal codes: `bad_request`, `wrong_market`, `bad_expiration`, `expired`, `bad_price`, `bad_size`,
`size_below_minimum`, `bad_signature` (a registered-signer signature the exchange refuses included), `signature_too_long` (copy C5), `signature_check_failed` (C5),
`unsupported_wallet` (C7), `market_not_open`, `market_closed`, `bad_option`, `nonce_mismatch`, `order_cancelled`,
`order_filled`, `account_refused_today`, `duplicate_order`, `too_many_orders`, `book_full` (409), `insufficient_cash`,
`insufficient_shares`; 503: `not_configured`, `chain_read_failed`, `refusal_list_unavailable`.

`400 account_refused` (the account was excluded for a day covering this booking while the request ran) also carries
`handedOff` and `handoff`: with `handoff` `accepted` or `unknown` the booking's match may still settle, and the booking is
removed when it reports.

An order's pass tries every waiting booking in arrival order, not only its own, so one request may hand off an older
booking. `handedOff` and `handoff` report a hand-off only when the request's own booking is in it; a booking handed off
in another request's pass learns it from the feed.

The two public routes (`POST /market/:id/orders`, `GET /book/:id`) answer browsers on Mako's own sites only
(`ALLOWED_ORIGINS` in `src/index.ts`: makomarket.xyz, www, beta, localhost 3000/3001; owner 2026-12-04). A listed
Origin is echoed back with `Vary: Origin`; any other origin gets no `Access-Control-Allow-Origin`. This keeps other
sites' pages from posting through a visitor's browser. It does not stop a script outside a browser: the signature is
still the order's only authentication, and no cookie is read. The secret-guarded routes answer no preflight.

## Not built yet (operations track)

Plan 10.1 `[r28]`: no product key is funded, nothing is deployed and no user trades until the operations track is
approved. These are left out on purpose:

- `mako-matcher/scripts/topup.mjs`, its reconciliation, baselines and theft alert (plan 6.3 steps 1 to 3);
- the release check of plan 10.3, and every test that needs it or the helper (release check, funding bound,
  reconciliation, top-up flow, baseline from the chain, retired keys, rotation and the day's clock, identity loss);
- `epsilon` and anything that reads it.

`wrangler.toml` therefore leaves `EXCHANGE_ADDRESS`, `K` and `FUNDER_ADDRESS` unset and has
`GATE_GT_PASSED = "false"`; `scripts/assert-bundle.mjs` fails if any of them is set.

## Choices where the plan is silent (each fails closed)

- The settler is given a proposal and answers `accepted` at once; it settles from its alarm and always reports back
  (fills, drops, marks released), also when it only holds a match.
- A refused account's booked orders are dropped in the market that learns of the refusal (the report names the
  account), and in any other market when that market next tries to match them (it asks the settler's list).
- A held match (config, pause, wallet short, cap, unreadable funder or trace) drops and counts nothing and goes back
  to the book; an unrecognised revert, a gas limit above the ceiling, and a sent revert with no readable trace stop
  that market until a person restarts it.
- The nonce is the larger of the node's pending count and the log's next nonce. A transaction whose nonce is passed
  with no receipt is "stranded": its whole reservation stays counted and its orders go back to the book.
- Recovery of a call the node still holds (visible by hash, no receipt, nonce unused) applies the same deadline,
  trading-close and pause checks as one the node lost: past a deadline, a zero-value self-transfer at the same nonce is
  logged ('replacement', reserved 0) then broadcast, at most once per `STRAND_WAIT_MS`. Neither transaction is believed
  to have lost until a receipt exists for that nonce: the marks stay held, nothing is reported, a late receipt for the
  original applies its real result, and a nonce passed with no receipt for it strands it as above.
- A simulated drop that rests on state a lagging node can show wrongly (cash, shares, role, signature, a wallet's code or
  trace) needs two sightings of the same failure for the same order within 10 minutes. A contrary look ends the earlier
  sighting: a simulation that would not revert clears the markers of the orders in that call (and only those), a wallet
  read as supported clears its 'lost' marker, a trace without outside code clears its 'trace_outsider' marker, and a
  nonce read as unused restarts the strand wait.
- A match that reverts `Overfill(<hash>)` does not delete the order on the revert's word. The settler reads the order's
  fill from the chain: cancelled, filled, or fewer than 10 shares left (plan 2) drops it as before; a valid remainder is
  reported as `reconcile` (the chain's total fill), and the market moves its book to it when the book is behind (the
  settler's storage was lost after a fill settled), or drops the order when the book was not behind. An unreadable chain
  keeps the order and the match goes back.
- A party whose check frame is missing from the simulation trace holds the match (it cannot be verified).
- The settler needs `PRIMARY_RPC_URL` (traces); the public RPC alone is not enough for it.

## Not built yet (phase B leftovers)

Dropping a market's orders at trading close when no settlement ever reported `TradingClosed` (the matcher learns it
only from a simulation), and a person's tool to release an in-flight mark the settler never reported on.

## Before any deploy

- **The 2-second book feed needs a custom-domain route.** `GET /book/:id` is served from the Cache API. Cloudflare's
  page https://developers.cloudflare.com/workers/runtime-apis/cache/ says: "Workers deployed to custom domains have
  access to functional `cache` operations." It says nothing for `*.workers.dev`, and the platform limits page and
  the workers.dev page do not mention the Cache API at all (read 2026-11-21). So treat the Cache API as a no-op on
  workers.dev: every feed request would reach the market object, and the "at most one object request per 2 seconds
  per market per location" bound would not hold. The bound needs a route on a zone the owner controls. The code is
  not changed for this (nothing here depends on it for correctness; only load does). Not tested on a real deploy.

## Running the gates

```
cd mako-matcher
pnpm install --frozen-lockfile --ignore-workspace
pnpm typecheck          # src and test
pnpm test               # vitest in workerd (the real Durable Objects, a fake chain, no network)
pnpm test:scripts       # node --test for scripts/vendor.mjs and scripts/assert-bundle.mjs
pnpm test:integration   # optional: real anvil node, needs the mako-contracts checkout at 2dc34f5 (not run in CI)
pnpm check:vendored     # vendored inputs vs sidecars (and vs the mako-contracts checkout where present)
pnpm bundle && pnpm assert-bundle
```

Tests use made-up bindings from `vitest.config.ts` (a test exchange address, an RPC host that does not exist) and a
fake node built from the real ABI (`test/fake.ts`); nothing leaves the machine. Every key in the vectors is derived
from a public label.
