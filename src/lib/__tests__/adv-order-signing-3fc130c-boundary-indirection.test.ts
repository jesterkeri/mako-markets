// Adversary pass on feat/order-signing 3fc130c, goal 4 (OFFCHAIN_MATCHING_PLAN 8.3). The boundary test pins wallet
// signing by (a) member names in the syntax tree, (b) RPC method literals folded from `+` chains and templates, and (c)
// the named import `{ useSignMessage } from 'wagmi'`. Each of these is bypassed by plain, unobfuscated indirection that
// the same file already half-handles for other spellings:
//  1. a member key held in a variable: `provider[key](...)` (fold() returns null for an Identifier, so the element-
//     access pin sees nothing) with the method name assembled from a variable, so no folded literal names it either;
//  2. wagmi's non-hook action `signMessage(config, ...)` from 'wagmi/actions' (an identifier call, not a member access,
//     and the pin matches only the import path 'wagmi');
//  3. a namespace import `import * as wagmi from 'wagmi'; wagmi.useSignMessage()` (the pin's regex needs braces).
// Each case plants ONE module in a temp COPY of the repo, runs the real boundary test there in a child vitest and
// expects it to FAIL. A case that passes the boundary test is the defect. Controls show the plain spelling is caught.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-3fc130c-ind-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-tmp","type":"module"}\n');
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

describe('a new wallet send or signature through plain indirection must trip the boundary test', () => {
  it('control: window.ethereum.request({ method: "eth_sendTransaction" }) is caught', () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-send.ts', `export const run = () => (window as unknown as { ethereum: { request(a: unknown): Promise<unknown> } }).ethereum.request({ method: 'eth_sendTransaction', params: [{}] });\n`));
    expect(passed).toBe(false);
  }, 200_000);

  it('control: import { useSignMessage } from "wagmi" in a new module is caught', () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-sign.ts', `import { useSignMessage } from 'wagmi';\nexport const useRun = () => useSignMessage();\n`));
    expect(passed).toBe(false);
  }, 200_000);

  it('the connected wallet is asked to send through a provider key held in a variable', () => {
    const passed = boundaryPassesWith(
      plant(
        'src/lib/adv-send.ts',
        `const key = 'request';\nconst head = 'eth_send';\nexport const run = () => (window as unknown as { ethereum: Record<string, (a: unknown) => Promise<unknown>> }).ethereum[key]({ method: head + 'Transaction', params: [{}] });\n`,
      ),
    );
    expect(passed, 'boundary test stayed green with a new eth_sendTransaction path on window.ethereum').toBe(false);
  }, 200_000);

  it("the connected wallet is asked to personal_sign through wagmi/actions signMessage", () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-sign.ts', `import { signMessage } from 'wagmi/actions';\nimport type { Config } from 'wagmi';\nexport const run = (config: Config, message: string) => signMessage(config, { message });\n`));
    expect(passed, 'boundary test stayed green with a new wallet signMessage path').toBe(false);
  }, 200_000);

  it('the connected wallet is asked to sign through a namespace import of wagmi', () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-sign.ts', `import * as wagmi from 'wagmi';\nexport const useRun = () => wagmi.useSignMessage();\n`));
    expect(passed, 'boundary test stayed green with a new wagmi.useSignMessage path').toBe(false);
  }, 200_000);
});
