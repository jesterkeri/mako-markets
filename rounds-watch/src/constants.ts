// Request budget of one watch run. Outside src/index.ts because workerd treats every named export of a Worker's
// main module as an entrypoint and refuses to start the Worker when one is a plain value (same trap as
// rounds-scheduler/src/constants.ts).

/// Outbound requests per run, set in index.ts's makeNet. The worst path (every report check, Telegram, Healthchecks) is
/// 2 RPC reads (the head read: roundCount, DURATION and the block, one Multicall3 request; then one Multicall3 round read
/// pinned to that block) + 1 RPC read for the wallet balances and house state (Multicall3, one request) + 2 Data Streams
/// reports for each of 4 rounds (MAX_CHECKS_PER_RUN) + Telegram + Healthchecks = 13 (test/budget.test.ts drives it).
export const MAX_REQUESTS = 16;

/// Durable Object calls in one run: acquire, commit (tried twice if the first throws), and advanceHcCursor. Cloudflare counts every call to a Durable
/// Object against `subrequests` as well as every fetch (developers.cloudflare.com/workers/platform/limits/#subrequests).
export const DO_CALLS = 4;

/// wrangler.toml's [limits] subrequests must stay at or above this (test/budget.test.ts reads both).
export const WORST_CASE_SUBREQUESTS = MAX_REQUESTS + DO_CALLS;
