# mako-rounds-watch

The independent alarm for rounds (TASKS T2.0d, INVARIANTS N21). Every 5 minutes it reads MakoRoundsV1 and
tells Joshua, once per round:

- a two-sided round still **unsettled 30 minutes after close**, by both the time of the block it was read at and the Worker clock;
- a round that **refunded NoPrice**;

and, for each, what the Data Streams API returned for **both** of the round's seconds, with the time it
asked. For a round still unsettled, both present says only that the API returned them: the watch does not
verify them on chain or simulate a settlement, so the alert points at the keeper and CRE first and the verifier
configuration second; one missing means it cannot settle unless the report appears. For a NoPrice refund the alert states only what the API returned at the check: a check made
after the refund cannot say why the refund happened.

**How it finds rounds.** Every active round is re-read each run (the contract caps non-terminal rounds at
10; past 40 the reads rotate, and none is dropped). A history cursor reads new round ids and always moves
forward, so a round left open for days never hides a newer one. A NoPrice refund goes into a queue once seen
and stays there until Telegram confirms its alert: a refunded round never changes, so it is not re-read.
Report checks are kept per round and rotate (never checked first, then the oldest), so every alerting round
gets its check within a few runs even while Telegram is down. Healthchecks stores 100,000 bytes per ping, so
the failure body is a capped summary plus a page of whole alert lines that rotates from ping to ping: every
line reaches Healthchecks within a few pings however large the backlog. The page moves on only after
Healthchecks accepts it (HTTP 2xx, body "OK"); a timeout, 429 or 5xx sends the same page again next run.

A one-sided round is not flagged: it never settles by design and refunds OneSided.

**Low wallet balance.** Each run reads the balance of the keeper, the two Rounds house creators and the pools
resolver wallet (one Multicall3 request, together with the house state below). A wallet holding less than **3 days of
its measured daily burn** (`src/thresholds.ts` cites each measurement) is said on Telegram when first seen and again
no sooner than every 6 hours while it stays below; a top-up ends it once every read for 15 minutes shows it at or above
the threshold, counted in the reads' own block time (one stale read from a lagging node, or a node stuck on one block,
is not a top-up; a read from a block older than one already judged is not judged at all). It is Telegram only: a low wallet does not hold
the Healthchecks check at `/fail`. If Telegram refuses the line, `/fail` is pinged with it in the body, also when the
round read failed in the same run. A balance that could not be read neither alerts nor clears an alert, and with nothing else to say
the run sends no ping, like any RPC failure.

**Missed Rounds slot.** Rounds are booked one per `INTERVAL_S` (2 hours) on whole multiples of it
(`rounds-scheduler/src/plan.ts`). A slot whose booking deadline (10 minutes before its start, the contract's minimum
lead, plus 60 seconds) has passed with no round starting then is said once, naming the slot and its house, and what
this run read, with its time: whether that house held an unfinished round, and how many rounds were active against the
cap. Those are facts, not why the scheduler skipped it (a run every 5 minutes cannot see the chain as the scheduler saw
it; owner 2026-12-02): the scheduler's logs say why. Slots are judged only once every round has been read, only from the
moment this watch first ran with slot judging, and every slot after the last one judged, so a slot missed while the watch
was down is still said (owner 2026-12-02), a message's worth per run. The round count and every round read come from
one block, read with its time, and a slot is judged only once that block's time is strictly past its booking deadline
(the contract still accepts a booking in the deadline's own second and refuses later ones), so a lagging node cannot make a booked slot look missing. A slot not yet said stays pending until Telegram
confirms it, at most 84 of them; beyond that the oldest are dropped and how many is said.

It holds no wallet key and sends nothing on-chain. It is separate from the keeper so it fails independently
of it, and from the V4 watchdog, which by design holds no credentials and signs nothing.

**Delivery.** Telegram (the watchdog's bot); an alert counts as said only when Telegram confirms it, and is
retried every run until then. Healthchecks is the independent path: `/fail` while any round is in an alert
condition or Telegram failed (the body carries the alert), `ok` otherwise; a watch that stops running is
caught by missing pings. An RPC outage sends no ping, so a lasting one shows up as missing pings; so does a node whose head block is more
than 15 minutes behind or ahead of the Worker's clock (it does not show the chain now). The balance and house read carries
its own block time too: more than 15 minutes off, its balances count as unread, so they neither alert nor end an alert. A Telegram failure in a
run whose state could not be saved still pings `/fail`. A commit that throws is tried once more, so one
transient failure does not repeat every delivered line. A Telegram failure whose `/fail` Healthchecks did not accept is
remembered, and every later run, an RPC outage included, pings `/fail` with its time until Healthchecks accepts one.

## Setup

1. In Healthchecks, create a check: period 5 minutes, grace 15 minutes.
2. `wrangler login`, then from this directory: `scripts/watch-secrets.sh` (Data Streams + Healthchecks),
   and the Telegram token and chat id with `mako-design/scripts/bw-secret-to-worker.sh` (see the script's header).
3. Set `ROUNDS_ADDRESS` in `wrangler.toml` `[vars]` once the contract is deployed, then `pnpm deploy`. The wallet addresses
   and `INTERVAL_S` in `[vars]` must match keeper/ and rounds-scheduler/.

Each run makes at most 16 outbound requests (`MAX_REQUESTS`) and 4 Durable Object calls (acquire, a commit tried at most twice, the Healthchecks cursor), all 20 allowed; the
worst path driven in `test/budget.test.ts` makes 13. Reads stop 2 requests below the cap and 25 seconds before the run's
120-second deadline, so Telegram and the Healthchecks fallback always have both left.

## Development

```
corepack pnpm@10.32.1 install --ignore-workspace
pnpm typecheck && pnpm test && pnpm bundle
```
