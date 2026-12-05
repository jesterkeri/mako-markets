// Adversary on 6f4ee05. The boundary test pins wallet signing by MEMBER NAME (sign, signMessage, sendTransaction,
// signTypedData, request, getProvider, ethereum, ...), by RPC method literal, and by wagmi import name. A viem wallet
// client's `writeContract` (and `sendCalls`, `sendRawTransaction`) is none of those, and the client can be built over an
// EIP-6963 announced provider (`event.detail.provider`) with no pinned name, or taken from a wagmi connector's own
// `getClient()`. Each case plants ONE new module in a temp COPY of the repo, runs the real boundary test there in a child
// vitest and expects it to FAIL (a new path that makes a connected wallet send must be a reviewed change).
// Controls: the unchanged copy passes; the plain `.sendTransaction` spelling is caught.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-6f4ee05-wc-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-6f4ee05-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    edit(tmp);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 150_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const plant = (rel: string, text: string) => (tmp: string) => {
  const f = join(tmp, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
};

describe('a new module that makes a connected wallet send must trip the boundary test', () => {
  it('control: the unchanged copy passes', () => {
    expect(boundaryPassesWith(() => {})).toBe(true);
  }, 200_000);

  it('control: a viem wallet client calling .sendTransaction is caught', () => {
    const passed = boundaryPassesWith(
      plant('src/lib/adv-send.ts', `export async function go(c: { sendTransaction(a: object): Promise<string> }) { return c.sendTransaction({}); }\n`),
    );
    expect(passed).toBe(false);
  }, 200_000);

  it('a viem wallet client over an EIP-6963 announced provider, sending with writeContract', () => {
    const passed = boundaryPassesWith(
      plant(
        'src/lib/adv-announced-send.ts',
        `import { createWalletClient, custom } from 'viem';
export function listen(onHash: (h: string) => void) {
  window.addEventListener('eip6963:announceProvider', (e: Event) => {
    const detail = (e as CustomEvent).detail as { provider: Parameters<typeof custom>[0] };
    const w = createWalletClient({ transport: custom(detail.provider) });
    void w.writeContract({ account: '0x0000000000000000000000000000000000000001', address: '0x0000000000000000000000000000000000000002', abi: [], functionName: 'x' } as never).then(onHash);
  });
}
`,
      ),
    );
    expect(passed, 'boundary test stayed green with a new module that sends a transaction from the user wallet').toBe(false);
  }, 200_000);

  it("a wagmi connector's own getClient(), sending with writeContract", () => {
    const passed = boundaryPassesWith(
      plant(
        'src/lib/adv-connector-send.ts',
        `import { useAccount } from 'wagmi';
export function useSendViaConnector() {
  const { connector } = useAccount();
  return async () => {
    const c = await (connector as unknown as { getClient(a: object): Promise<{ writeContract(a: object): Promise<string> }> }).getClient({});
    return c.writeContract({ address: '0x0000000000000000000000000000000000000002', abi: [], functionName: 'x' });
  };
}
`,
      ),
    );
    expect(passed, 'boundary test stayed green with a connector client that sends').toBe(false);
  }, 200_000);
});
