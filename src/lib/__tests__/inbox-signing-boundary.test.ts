// INBOX_GAP_PLAN r18 item 3 and [G1], as a build gate over the source: (1) Mako Market never offers to remove the
// authenticator, so no module calls Privy's MFA screen (it has "Remove") or any unenroll method; (2) the embedded
// wallet's signing and export are reached only from the listed modules, so a new signing path cannot appear
// unreviewed. Each allow-list entry carries its reason; adding one is a reviewed change to this file.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const SRC = join(ROOT, 'src');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(p));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}
const FILES = sourceFiles(SRC).map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') }));
/// Code only: the file parsed by TypeScript and printed back without comments, so a comment that names a call is not
/// a call, while string and template literals (whatever their quotes, and whatever "//" they contain) stay in the
/// text the pins search. A regex stripper hid the rest of a line after a "//" inside a string (adversary on 989c6e9).
const printer = ts.createPrinter({ removeComments: true });
function code(t: string, path = 'file.ts'): string {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return printer.printFile(ts.createSourceFile(path, t, ts.ScriptTarget.Latest, false, kind));
}
/// A JSON-RPC method name as a literal in any quote style: '…', "…" or `…`.
const method = (name: string) => new RegExp(`['"\`]${name}['"\`]`);
const CODE = FILES.map((f) => ({ path: f.path, code: code(f.text, f.path) }));
const filesMatching = (re: RegExp) => CODE.filter((f) => re.test(f.code)).map((f) => f.path).sort();

describe('the authenticator is never removable from Mako Market [G1]', () => {
  it('no module calls Privy’s MFA screen or any unenroll method', () => {
    expect(filesMatching(/showMfaEnrollmentModal|unenrollWith(Totp|Sms|Passkey)|\bunenroll\s*\(/)).toEqual([]);
  });
});

describe('the embedded wallet signs and exports only from the listed modules (item 3)', () => {
  it('getEthereumProvider: the signer bridge, and the dev-only matrix harness', () => {
    expect(filesMatching(/\bgetEthereumProvider\s*\(/)).toEqual([
      'src/app/dev/privy-matrix/Harness.tsx', // dev pages only (devPagesAllowed; privy-matrix-gate.test.ts)
      'src/components/PrivyAuth.tsx', // EmbeddedSignerBridge: hands the provider to embedded-signer.ts
    ]);
  });

  it('personal_sign: the Safe operation signer, and the dev-only matrix harness', () => {
    expect(filesMatching(method('personal_sign'))).toEqual([
      'src/app/dev/privy-matrix/Harness.tsx', // dev pages only
      'src/lib/embedded-signer.ts', // signSafeOpHash (Safe operations) and signOrderForSafe (orders): the two Safe signing boundaries
    ]);
  });

  it('eth_sign (signs any 32 bytes): nowhere', () => {
    // Why: raw eth_sign would sign whatever hash it is handed, the thing the no-hash rule of plan 8.1 forbids.
    expect(filesMatching(method('eth_sign'))).toEqual([]);
  });

  it('Privy exportWallet: the export action (fresh code first), and the dev-only matrix harness', () => {
    expect(filesMatching(/\bexportWallet\b/)).toEqual([
      'src/app/dev/privy-matrix/Harness.tsx', // dev pages only
      'src/components/PrivyAuth.tsx', // EmbeddedActionsProvider.exportKey: clears MFA, then exports
    ]);
  });

  it('Privy useSignMessage: only the sign-in proof', () => {
    const privySign = FILES.filter((f) => /import\s*\{[^}]*\buseSignMessage\b[^}]*\}\s*from\s*['"]@privy-io\/react-auth['"]/.test(f.text)).map((f) => f.path);
    expect(privySign).toEqual(['src/components/signin/PrivyEmailBridge.tsx']); // the proof message (privy-gated-signin.ts)
  });

  it('signTypedData (any spelling, wagmi hook or eth_signTypedData_v4): exactly two modules, both order signers', () => {
    // OFFCHAIN_MATCHING_PLAN 8.3, with the registered-signer fallback in scope (S1 decision record: it fired). Before
    // the order book, nothing signed typed data. Now an order is signed typed-data-wise in exactly two places, and a
    // third appearing would be an unreviewed signing path. The match is any spelling of the name (hook, action or the
    // JSON-RPC method string), because 'eth_signTypedData_v4' has no word boundary before 'sign'.
    expect(filesMatching(/signTypedData/i)).toEqual([
      'src/lib/embedded-signer.ts', // signOrderForSafe, registered form: the embedded EOA signs the Order typed data (plan 4.5)
      'src/lib/wallet-order-signer.ts', // wagmi useSignTypedData: a connected wallet signs its own Order (plan 8.2)
    ]);
  });

  it('eth_signTypedData_v4 is requested only by the embedded signer, and wagmi useSignTypedData only by the wallet order signer', () => {
    // Why: the embedded wallet must only ever sign through signOrderForSafe's checks (release record, maker == Safe,
    // supported-Safe result, mismatch and sign-out guards); the wagmi hook belongs to external wallets only.
    expect(filesMatching(method('eth_signTypedData_v4'))).toEqual(['src/lib/embedded-signer.ts']);
    expect(filesMatching(/\buseSignTypedData\b/)).toEqual(['src/lib/wallet-order-signer.ts']);
  });

  it('embedded-signer.ts exports exactly signSafeOpHash and signOrderForSafe as signing functions', () => {
    // Why (plan 8.3): a function that signs any 32 bytes could be handed a SafeOp hash by a compromised server, so
    // the list of exported signers is pinned; signOrderForSafe takes typed fields, never a hash.
    const src = code(readFileSync(join(SRC, 'lib/embedded-signer.ts'), 'utf8'), 'embedded-signer.ts');
    const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]).filter((n) => /^sign/i.test(n)).sort();
    expect(names).toEqual(['signOrderForSafe', 'signSafeOpHash']);
    expect(src).not.toMatch(/export\s+(?:const|let|var)\s+\w*sign\w*/i);
    const orderSigner = src.slice(src.indexOf('export async function signOrderForSafe'));
    expect(orderSigner).toMatch(/order:\s*OrderFields/);
    expect(orderSigner).not.toMatch(/\bhash:\s*Hex/);
  });

  it('every order-signing path asserts the exchange release record first', () => {
    // Why (plan 8.1 step 1, 8.2): no record or a different chain or exchange signs nothing, including the wallet path.
    for (const file of ['lib/embedded-signer.ts', 'lib/wallet-order-signer.ts']) {
      const src = code(readFileSync(join(SRC, file), 'utf8'), file);
      expect(src, file).toMatch(/assertExchangeRelease\(/);
    }
  });

  it('wagmi useSignMessage stays on external wallets: SIWE sign-in, admin and the wallet prompt', () => {
    const wagmiSign = FILES.filter((f) => /import\s*\{[^}]*\buseSignMessage\b[^}]*\}\s*from\s*['"]wagmi['"]/.test(f.text)).map((f) => f.path).sort();
    expect(wagmiSign).toEqual([
      'src/components/AdminLogin.tsx',
      'src/components/profile/WalletSignInPrompt.tsx',
      'src/components/signin/SignInDialog.tsx',
    ]);
  });
});

describe('the wallet is created only after the server recorded the enrollment checkpoint (migration 0014)', () => {
  const dialog = code(readFileSync(join(SRC, 'components/signin/SignInDialog.tsx'), 'utf8'), 'SignInDialog.tsx');
  /// The body of one handler, from its declaration to the next `const ... = async` handler.
  const handler = (name: string) => {
    const start = dialog.indexOf(`const ${name} = async`);
    expect(start, name).toBeGreaterThan(-1);
    const next = dialog.indexOf('= async', start + name.length + 20);
    return dialog.slice(start, next === -1 ? undefined : next);
  };
  it('every createWallet call in the dialog comes after confirmWalletFree in the same handler', () => {
    for (const name of ['finishEnroll', 'setupWallet']) {
      const body = handler(name);
      const cp = body.indexOf('confirmWalletFree(');
      const create = body.indexOf('gate.createWallet(');
      expect(cp, `${name} calls confirmWalletFree`).toBeGreaterThan(-1);
      expect(create, `${name} creates the wallet`).toBeGreaterThan(cp);
    }
    // And no other place in the app creates an embedded wallet.
    expect(filesMatching(/\.createWallet\s*\(|\bcreateWallet\s*\(\s*\)/)).toEqual([
      'src/app/dev/privy-matrix/Harness.tsx', // dev pages only (devPagesAllowed; privy-matrix-gate.test.ts)
      'src/components/signin/PrivyEmailBridge.tsx', // the bridge's createWallet, called only by the dialog's two handlers
      'src/components/signin/SignInDialog.tsx', // finishEnroll and setupWallet, each after confirmWalletFree
      'src/lib/privy-gated-signin.ts', // the GateBridge interface's declaration, not a call
    ]);
  });
});

describe('the Privy client configuration (src/components/PrivyAuth.tsx)', () => {
  const config = readFileSync(join(SRC, 'components/PrivyAuth.tsx'), 'utf8');
  const wallets = config.match(/embeddedWallets:\s*\{[^\n]*\}/)?.[0] ?? '';

  it('creates no wallet at login on either chain ([C5], [D1])', () => {
    expect(wallets).toMatch(/ethereum:\s*\{\s*createOnLogin:\s*'off'\s*\}/);
    expect(wallets).toMatch(/solana:\s*\{\s*createOnLogin:\s*'off'\s*\}/);
  });

  it("hides Privy's own sign/send pop-up: Mako's confirm sheet is the confirmation (live beta test 2026-10-07)", () => {
    expect(wallets).toMatch(/showWalletUIs:\s*false/);
  });
});
