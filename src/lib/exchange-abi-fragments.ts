// ABI fragments of MakoOutcomeExchangeV1 for the gas-free (sponsored) exchange actions, and their selectors.
// Browser-safe (no server-only import): shared by exchange-call-allowlist.ts (server) and exchange-client.ts.
// Signatures are taken from the compiled contract (mako-contracts methodIdentifiers); the tests pin the selectors.

export const MX_SELECTORS = {
  deposit: '0xb6b55f25',
  withdraw: '0x2e1a7d4d',
  cancelOrders: '0x39ccdd5d',
  incrementNonce: '0x627cdcb9',
  mintSets: '0x78c530fc',
  mergeSets: '0x03ccf5ba',
  redeem: '0xdb006a75',
  setOrderSigner: '0x937832f9',
} as const;

/// The exact signatures behind MX_SELECTORS, for the tests that pin them against the compiled contract's selectors.
export const MX_SIGNATURES = {
  deposit: 'deposit(uint256)',
  withdraw: 'withdraw(uint256)',
  cancelOrders: 'cancelOrders((uint256,address,uint256,uint8,bool,uint8,uint128,uint64,uint64)[])',
  incrementNonce: 'incrementNonce()',
  mintSets: 'mintSets(uint256,uint256)',
  mergeSets: 'mergeSets(uint256,uint256)',
  redeem: 'redeem(uint256)',
  setOrderSigner: 'setOrderSigner(address)',
} as const;

/// MakoOutcomeExchangeV1 `LOT`: mint and merge sizes are whole multiples of it (BadSize otherwise).
export const MX_LOT = 10_000n;

const u256 = (name: string) => ({ name, type: 'uint256' }) as const;
const ORDERS = {
  name: 'os',
  type: 'tuple[]',
  components: [
    u256('salt'),
    { name: 'maker', type: 'address' },
    u256('marketId'),
    { name: 'option', type: 'uint8' },
    { name: 'isBuy', type: 'bool' },
    { name: 'price', type: 'uint8' },
    { name: 'size', type: 'uint128' },
    { name: 'expiration', type: 'uint64' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;
const fn = <N extends string, I extends readonly unknown[]>(name: N, inputs: I) =>
  ({ type: 'function', name, stateMutability: 'nonpayable', inputs, outputs: [] }) as const;

export const exchangeSponsoredAbi = [
  fn('deposit', [u256('amount')] as const),
  fn('withdraw', [u256('amount')] as const),
  fn('cancelOrders', [ORDERS] as const),
  fn('incrementNonce', [] as const),
  fn('mintSets', [u256('m'), u256('n')] as const),
  fn('mergeSets', [u256('m'), u256('n')] as const),
  fn('redeem', [u256('m')] as const),
  fn('setOrderSigner', [{ name: 'signer', type: 'address' }] as const),
] as const;

