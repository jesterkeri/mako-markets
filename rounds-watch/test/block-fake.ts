// Multicall3's block views for the fake chains: the watch reads the block number and its time in the same call as the
// round count (src/run.ts). `nowS` is the fake chain's head time; a lagging node answers an older one.
import { decodeFunctionData, encodeAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { BLOCK_ABI } from '../src/multicall';

const SELECTORS = new Set(BLOCK_ABI.map((f) => toFunctionSelector(f)));

export function answerBlock(data: Hex, nowS: number): Hex | null {
  if (!SELECTORS.has(data.slice(0, 10) as Hex)) return null;
  const { functionName } = decodeFunctionData({ abi: BLOCK_ABI, data });
  // one block a second, numbered by its time: both views answer nowS
  void functionName;
  return encodeAbiParameters([{ type: 'uint256' }], [BigInt(nowS)]);
}
