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

/// Every script Next can bundle (allowJs is on), and helper modules inside __tests__ directories too, since production
/// code could import one. Only test files themselves (*.test.* / *.spec.*) are left out: they hold mocks of these very
/// calls, and a separate pin below proves no production module imports one (adversary on 8314c94).
const SCRIPT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
function allScripts(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    // No directory is skipped, node_modules included: only the repo root's node_modules is third-party code, and this
    // walks src/ and scripts/ alone, so a nested one is app code reachable by a relative import (adversary on 867c85b).
    if (statSync(p).isDirectory()) {
      out.push(...allScripts(p));
    } else if (SCRIPT.test(name)) {
      out.push(p);
    }
  }
  return out;
}
/// scripts/ too: a script there can be imported by src/ (or run by hand with real keys), so a wrapper in scripts/ must not
/// hide a signing call from these pins (Codex ORDER_SIGNING R1 F1). The import-root pin below keeps every other root out.
const SCRIPTS_DIR = join(ROOT, 'scripts');
const SCRIPTS = [...allScripts(SRC), ...allScripts(SCRIPTS_DIR)];
const FILES = SCRIPTS.filter((p) => !TEST_FILE.test(p)).map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') }));
/// Code only: the file parsed by TypeScript and printed back without comments, so a comment that names a call is not
/// a call, while string and template literals (whatever their quotes, and whatever "//" they contain) stay in the
/// text the pins search. A regex stripper hid the rest of a line after a "//" inside a string (adversary on 989c6e9).
const printer = ts.createPrinter({ removeComments: true });
function kindOf(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
const parse = (t: string, path: string) => ts.createSourceFile(path, t, ts.ScriptTarget.Latest, true, kindOf(path));
function code(t: string, path = 'file.ts'): string {
  return printer.printFile(parse(t, path));
}
const isLoadCall = (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'));
/// The module specifiers a file loads: static import and export-from, and import() and require() whose argument folds
/// to a string (adversary on 3fc130c: import('./x.' + 'test') passed). A load that does not fold is listed by
/// `unfoldedLoads` and pinned below.
function specifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const consts = constsOf(sf);
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) out.push(n.moduleReference.expression.text);
    if (isLoadCall(n) && n.arguments.length > 0) {
      const v = fold(n.arguments[0], consts);
      if (v !== null) out.push(v);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
/// import() and require() calls whose module cannot be read from the source.
function unfoldedLoads(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const consts = constsOf(sf);
  const visit = (n: ts.Node) => {
    if (isLoadCall(n) && (n.arguments.length === 0 || fold(n.arguments[0], consts) === null)) out.push(n.getText(sf));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
type Consts = Map<string, ts.Expression | null>;
/// Every `const name = <expression>` in a file, by name; a name declared more than once maps to null (not resolved).
function constsOf(sf: ts.SourceFile): Consts {
  const out: Consts = new Map();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isVariableDeclarationList(n.parent) && n.parent.flags & ts.NodeFlags.Const) {
      out.set(n.name.text, out.has(n.name.text) ? null : n.initializer);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
/// A string expression's value when it is built only from literals (`+` chains, templates) and the file's own consts
/// of such values, else null (adversary on 3fc130c: `const key = 'request'; provider[key](...)` passed).
function fold(n: ts.Expression, consts: Consts = new Map(), depth = 0): string | null {
  if (depth > 16) return null;
  const f = (e: ts.Expression) => fold(e, consts, depth + 1);
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) return f(n.expression);
  if (ts.isIdentifier(n)) {
    const init = consts.get(n.text);
    return init ? f(init) : null;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = f(n.left);
    const r = l === null ? null : f(n.right);
    return l === null || r === null ? null : l + r;
  }
  if (ts.isTemplateExpression(n)) {
    let t = n.head.text;
    for (const span of n.templateSpans) {
      const v = f(span.expression);
      if (v === null) return null;
      t += v + span.literal.text;
    }
    return t;
  }
  return null;
}
/// Every string the program can see as written: each literal's value (escapes resolved), and every `+` chain of
/// literals folded into one string (adversary on db8aea6: '\u0070ersonal_sign' and 'personal_' + 'sign' passed a scan
/// of the printed source). Each is appended quoted, so the pins below match it as a literal.
function literalValues(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const consts = constsOf(sf);
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isBinaryExpression(n) || ts.isTemplateExpression(n)) {
      const v = fold(n as ts.Expression, consts);
      if (v !== null) out.push(v);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
/// A JSON-RPC method name as a literal in any quote style: '…', "…" or `…`.
const method = (name: string) => new RegExp(`['"\`]${name}['"\`]`);
const CODE = FILES.map((f) => ({
  path: f.path,
  code: `${code(f.text, f.path)}\n${literalValues(parse(f.text, f.path)).map((v) => `'${v}'`).join('\n')}`,
}));
const filesMatching = (re: RegExp) => CODE.filter((f) => re.test(f.code)).map((f) => f.path).sort();

/// Every named import from any `@privy-io/*` package, by file (the pin below). Harness.tsx: dev pages only;
/// PrivyAuth.tsx: the provider, MFA, and the wallet handed to embedded-signer.ts; PrivyEmailBridge.tsx: sign-in (email
/// code, wallet creation, the sign-in proof message); privy-server.ts: server-side session checks; the two scripts are
/// operator tools run by hand with the app secret, read-only.
const EXPECTED_PRIVY = [
  'scripts/check-privy-config.ts: @privy-io/node PrivyClient', // release gate, reads app settings only (operator, never bundled)
  'scripts/privy-why-locked.ts: @privy-io/node PrivyClient', // support diagnostic, reads one user and wallet resource only
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth useCreateWallet',
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth useLoginWithEmail',
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth useMfa',
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth useMfaEnrollment',
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth usePrivy',
  'src/app/dev/privy-matrix/Harness.tsx: @privy-io/react-auth useWallets',
  'src/components/PrivyAuth.tsx: @privy-io/react-auth PrivyProvider',
  'src/components/PrivyAuth.tsx: @privy-io/react-auth useMfa',
  'src/components/PrivyAuth.tsx: @privy-io/react-auth usePrivy',
  'src/components/PrivyAuth.tsx: @privy-io/react-auth useWallets',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useCreateWallet',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useLoginWithEmail',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useMfa',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useMfaEnrollment',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth usePrivy',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useSignMessage',
  'src/components/signin/PrivyEmailBridge.tsx: @privy-io/react-auth useWallets',
  'src/lib/privy-server.ts: @privy-io/node NotFoundError',
  'src/lib/privy-server.ts: @privy-io/node PrivyClient',
];

/// Every literal naming a wallet method that signs or sends (the pin below). eth_sign_envelope is Mako's own name for
/// a Safe signature form, not a wallet method; it is listed so a real eth_sign* method stays caught.
const EXPECTED_RPC_METHODS = [
  'src/app/api/aa/send/route.ts: eth_sign_envelope', // Mako's signature-form label (user-op.ts), not an RPC call
  'src/app/dev/privy-matrix/Harness.tsx: personal_sign', // dev pages only
  'src/lib/embedded-signer.ts: eth_signTypedData_v4', // signOrderForSafe, registered form
  'src/lib/embedded-signer.ts: personal_sign', // signSafeOpHash and signOrderForSafe
  'src/lib/user-op.ts: eth_sign_envelope', // Mako's signature-form label, not an RPC call
];

/// Imports that leave src/ and scripts/: one, a test-runner config (it configures vitest and holds no app code).
/// import() and require() calls whose module is not in the source (the pin below). Both in a dev-only browser test
/// harness that loads Playwright and esbuild by path; nothing in the app imports it.
const EXPECTED_UNFOLDED_LOADS = [
  "src/browser-tests/intel-strip-harness.ts: require(PW)",
  "src/browser-tests/intel-strip-harness.ts: require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))",
];
/// Every wagmi import whose name signs or sends, by file (the pin below). External wallets only: useSignMessage for
/// SIWE sign-in, admin login and the wallet prompt; useSignTypedData for the wallet order signer (plan 8.2);
/// useWriteContract for the user's own wallet transactions (bets, claims, pools, rounds, sends, private markets).
const EXPECTED_WAGMI_SIGNING = [
  'src/components/AdminLogin.tsx: wagmi useSignMessage',
  'src/components/profile/WalletSignInPrompt.tsx: wagmi useSignMessage',
  'src/components/signin/SignInDialog.tsx: wagmi useSignMessage',
  'src/lib/hooks.ts: wagmi useWriteContract',
  'src/lib/private-markets/use-create-market.ts: wagmi useWriteContract',
  'src/lib/private-markets/use-pm-bet-stake.ts: wagmi useWriteContract',
  'src/lib/private-markets/use-pm-single-arg-action.ts: wagmi useWriteContract',
  'src/lib/use-pool-tx.ts: wagmi useWriteContract',
  'src/lib/use-round-tx.ts: wagmi useWriteContract',
  'src/lib/use-wallet-send.ts: wagmi useWriteContract',
  'src/lib/wallet-order-signer.ts: wagmi useSignTypedData',
];
/// Calls that read a property by a key argument: `Reflect.get(t, k)`, `Reflect.getOwnPropertyDescriptor(t, k)`,
/// `Object.getOwnPropertyDescriptor(t, k)` (Codex ORDER_SIGNING R2 F1).
const REFLECTIVE_READS = new Set(['get', 'getOwnPropertyDescriptor']);
const EXPECTED_OUTSIDE_ROOTS = ['src/lib/__chromium__/vitest.config.ts -> ../../../vitest.config'];

/// Wallet signing and sending members (and provider `.request`) in every production module, one entry per use, each
/// with its reason (the pin below). A new use anywhere, or one more in a listed file, is a reviewed change here.
const EXPECTED_WALLET_MEMBERS = [
  'scripts/auto-resolver.mts: .writeContract', // operator's local resolver, viem wallet from its own key; never bundled
  'scripts/rotate-admin.mts: .sendTransaction', // operator's one-off admin rotation, viem wallet from the admin key; never bundled
  'scripts/rotate-admin.mts: .writeContract', // operator's one-off admin rotation, viem wallet from the admin key; never bundled
  'scripts/rotate-admin.mts: .writeContract',
  'scripts/rotate-admin.mts: .writeContract',
  'scripts/rotate-admin.mts: .writeContract',
  'scripts/seed-crypto.mts: .writeContract', // operator seed script, viem wallet from a local key; never bundled
  'scripts/seed-football.mts: .writeContract', // operator seed script, viem wallet from a local key; never bundled
  'scripts/seed-nba.mts: .writeContract', // operator seed script, viem wallet from a local key; never bundled
  'scripts/seed.mts: .writeContract', // operator seed script, viem wallet from a local key; never bundled
  'src/app/dev/privy-matrix/Harness.tsx: .getEthereumProvider', // dev pages only
  'src/app/dev/privy-matrix/Harness.tsx: .request', // dev pages only: the matrix personal_sign probe
  'src/app/dev/privy-matrix/Harness.tsx: { exportWallet }', // dev pages only
  'src/app/pools/[id]/pnl/[tx]/[log]/[state]/page.tsx: .sign', // a share card's + or - sign, not a signature
  'src/app/pools/[id]/pnl/[tx]/[log]/[state]/page.tsx: .sign',
  'src/components/AdminLogin.tsx: { signMessageAsync }', // wagmi useSignMessage (pinned in the wagmi list): admin sign-in proof
  'src/components/PrivyAuth.tsx: .getEthereumProvider', // EmbeddedSignerBridge: hands the provider to embedded-signer.ts
  'src/components/PrivyAuth.tsx: { exportWallet }', // EmbeddedActionsProvider.exportKey: clears MFA, then exports
  'src/components/profile/WalletSignInPrompt.tsx: { signMessageAsync }', // wagmi useSignMessage: wallet sign-in proof
  'src/components/signin/PrivyEmailBridge.tsx: { signMessage }', // useSignMessage: the sign-in proof message only
  'src/components/signin/SignInDialog.tsx: { signMessageAsync }', // wagmi useSignMessage: wallet sign-in proof
  'src/lib/embedded-signer.ts: .request', // inside signSafeOpHash and signOrderForSafe only (pinned below)
  'src/lib/embedded-signer.ts: .request',
  'src/lib/embedded-signer.ts: .request',
  'src/lib/embedded-signer.ts: .request',
  'src/lib/hooks.ts: { writeContractAsync }', // wagmi useWriteContract: the connected wallet sends its own pool/round tx
  'src/lib/hooks.ts: { writeContractAsync }',
  'src/lib/hooks.ts: { writeContractAsync }',
  'src/lib/hooks.ts: { writeContractAsync }',
  'src/lib/hooks.ts: { writeContractAsync }',
  'src/lib/leaderboard/rpc-gate.ts: .request', // a viem transport wrapper around a public RPC read client
  'src/lib/pnl-card-image.tsx: .sign', // a share card's + or - sign
  'src/lib/pnl-card-image.tsx: .sign',
  'src/lib/pnl-card-image.tsx: .sign',
  'src/lib/pnl-card-image.tsx: .sign',
  'src/lib/pnl-card-image.tsx: .sign',
  'src/lib/pnl-card-image.tsx: .sign',
  'src/lib/pnl-card-image.tsx: { sign }', // a share card's + or - sign (SignedText prop)
  'src/lib/private-markets/use-create-market.ts: .request', // viem simulateContract's result (sim.request), sent by the user's own wallet
  'src/lib/private-markets/use-create-market.ts: { writeContractAsync }', // wagmi useWriteContract (dark PM)
  'src/lib/private-markets/use-pm-bet-stake.ts: .request', // viem simulateContract's result (sim.request)
  'src/lib/private-markets/use-pm-bet-stake.ts: .request',
  'src/lib/private-markets/use-pm-bet-stake.ts: { writeContractAsync }', // wagmi useWriteContract (dark PM)
  'src/lib/private-markets/use-pm-bet-stake.ts: { writeContractAsync }',
  'src/lib/private-markets/use-pm-single-arg-action.ts: .request', // viem simulateContract's result (sim.request)
  'src/lib/private-markets/use-pm-single-arg-action.ts: { writeContractAsync }', // wagmi useWriteContract (dark PM)
  'src/lib/privy-config-check.ts: .ethereum', // Privy app settings' embedded_wallets.ethereum (create_on_login), not a provider
  'src/lib/privy-config-check.ts: .ethereum',
  'src/lib/sentry-options.ts: .request', // Sentry's event.request, scrubbed before sending
  'src/lib/sentry-options.ts: .request',
  'src/lib/sentry-options.ts: .request',
  'src/lib/sentry-options.ts: .request',
  'src/lib/sentry-options.ts: .request',
  'src/lib/sentry-options.ts: .request',
  'src/lib/use-pool-tx.ts: { writeContractAsync }', // wagmi useWriteContract: the connected wallet's own pool tx
  'src/lib/use-round-tx.ts: { writeContractAsync }', // wagmi useWriteContract: the connected wallet's own round tx
  'src/lib/use-wallet-send.ts: { writeContractAsync }', // wagmi useWriteContract, handed to wallet-send.ts
  'src/lib/wallet-auth-client.ts: .signMessageAsync', // calls the signMessageAsync the sign-in components pass in
  'src/lib/wallet-order-signer.ts: .signTypedData', // the wallet order signer (plan 8.2)
  'src/lib/wallet-order-signer.ts: { signTypedDataAsync }', // wagmi useSignTypedData: a connected wallet signs its own Order (plan 8.2)
  'src/lib/wallet-send.ts: .writeContractAsync', // calls the writeContractAsync use-wallet-send.ts passes in
];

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

  it('wallet RPC methods that sign or send: only the listed ones, where listed', () => {
    // Why (adversary on 601be17): eth_sendTransaction asked of a provider an allowed module already holds passed, as
    // only three method names were pinned. Any literal naming such a method is listed here, so a new one fails.
    const RPC = /^(eth_sign\w*|eth_sendTransaction|eth_sendRawTransaction|personal_\w+|wallet_(send|sign|grant)\w*)$/;
    const seen: string[] = [];
    for (const f of FILES) for (const v of literalValues(parse(f.text, f.path))) if (RPC.test(v)) seen.push(`${f.path}: ${v}`);
    expect([...new Set(seen)].sort()).toEqual(EXPECTED_RPC_METHODS);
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
    // the signers are pinned; signOrderForSafe takes typed fields, never a hash. Read from the syntax tree, not by name
    // (adversary on 8314c94: an export named approveDigest, an export list and a default export all passed a
    // name-prefix pin): (1) every exported value is listed, whatever its name or export form; (2) every provider
    // request in the file, and so every signing call, sits inside one of the two signers.
    const path = 'src/lib/embedded-signer.ts';
    const sf = parse(readFileSync(join(ROOT, path), 'utf8'), path);
    const exported: string[] = [];
    const exportedHere = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    for (const st of sf.statements) {
      if (ts.isExportAssignment(st)) exported.push('default');
      else if (ts.isExportDeclaration(st)) {
        if (st.isTypeOnly) continue;
        if (!st.exportClause || !ts.isNamedExports(st.exportClause)) exported.push('*');
        else for (const e of st.exportClause.elements) if (!e.isTypeOnly) exported.push(e.name.text);
      } else if (exportedHere(st)) {
        if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) continue;
        if (isDefault(st)) exported.push('default');
        else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) exported.push(d.name.getText(sf));
        else exported.push((st as ts.FunctionDeclaration | ts.ClassDeclaration).name?.text ?? '?');
      }
    }
    expect(exported.sort()).toEqual([
      'EmbeddedSignerCancelled',
      'EmbeddedSignerMismatch',
      'EmbeddedSignerMissing',
      'EmbeddedSignerNotReady',
      'EmbeddedSignerUnavailable',
      'OrderSigningRefused',
      'clearEmbeddedSigner',
      'markEmbeddedSignerMissing',
      'markEmbeddedSignerUnavailable',
      'orderFormFor', // picks 'safe' or 'registered' from a chain read; signs nothing
      'registerEmbeddedSigner',
      'signOrderForSafe',
      'signSafeOpHash',
    ]);
    const SIGNERS = new Set(['signSafeOpHash', 'signOrderForSafe']);
    const outside: string[] = [];
    const visit = (n: ts.Node, fn: string | null) => {
      const here = ts.isFunctionDeclaration(n) && n.parent === sf ? (n.name?.text ?? 'default') : fn;
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'request' && !(here && SIGNERS.has(here))) outside.push(`${here ?? 'top level'}: ${n.getText(sf)}`);
      ts.forEachChild(n, (c) => visit(c, here));
    };
    visit(sf, null);
    expect(outside).toEqual([]);
    const orderSigner = code(readFileSync(join(ROOT, path), 'utf8'), path);
    const body = orderSigner.slice(orderSigner.indexOf('export async function signOrderForSafe'));
    expect(body).toMatch(/order:\s*OrderFields/);
    expect(body).not.toMatch(/\bhash:\s*Hex/);
  });

  it('Privy is imported by name only, and exactly these names in exactly these files', () => {
    // Why: Privy's own hooks reach the embedded wallet without any method string (adversary on db8aea6:
    // useSendTransaction, useSignTransaction and useSign7702Authorization sign or send anything, and a namespace import
    // reached useSignMessage past the named-import pin). A new hook, file or import form is a reviewed change here.
    const seen: string[] = [];
    for (const f of FILES) {
      const sf = parse(f.text, f.path);
      const visit = (n: ts.Node) => {
        if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith('@privy-io/')) {
          const clause = n.importClause;
          if (!clause || clause.name || (clause.namedBindings && !ts.isNamedImports(clause.namedBindings))) {
            seen.push(`${f.path}: ${n.moduleSpecifier.text} imported whole`);
          } else if (!clause.isTypeOnly && clause.namedBindings) {
            for (const e of clause.namedBindings.elements) if (!e.isTypeOnly) seen.push(`${f.path}: ${n.moduleSpecifier.text} ${(e.propertyName ?? e.name).text}`);
          }
        } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith('@privy-io/')) {
          seen.push(`${f.path}: ${n.moduleSpecifier.text} re-exported`);
        } else if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0]) && n.arguments[0].text.startsWith('@privy-io/')) {
          seen.push(`${f.path}: ${n.arguments[0].text} loaded at run time`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(seen.sort()).toEqual(EXPECTED_PRIVY);
  });

  it('wallet signing and sending members, and provider requests, appear only where listed', () => {
    // Why: usePrivy() and useWallets() are allowed imports, and their results sign or send with no method string
    // (adversary on b5658b3: usePrivy().sendTransaction, usePrivy().signMessage and wallet.sign(m) added to
    // PrivyAuth.tsx passed). Read from the syntax tree (member accesses and destructured names), so prose such as
    // "sign in" is not counted.
    // `ethereum` and `getProvider` too: an injected wallet's provider or a connector's (adversary on 3fc130c).
    // Contract writes, batched calls, raw sends and the clients that make them too (adversary on 6f4ee05: a viem wallet
    // client over an EIP-6963 provider, and a wagmi connector's getClient(), each sending with writeContract, passed).
    const MEMBERS = new Set(['sign', 'signMessage', 'signTransaction', 'sendTransaction', 'signTypedData', 'signAuthorization', 'sign7702Authorization', 'signRawHash', 'signHash', 'exportWallet', 'getEthereumProvider', 'request', 'ethereum', 'getProvider',
      'writeContract', 'writeContractSync', 'deployContract', 'sendRawTransaction', 'sendRawTransactionSync', 'sendTransactionSync', 'sendCalls', 'sendCallsSync', 'sendUserOperation',
      'signMessageAsync', 'signTypedDataAsync', 'sendTransactionAsync', 'writeContractAsync', 'sendCallsAsync', 'deployContractAsync',
      'getClient', 'getWalletClient', 'getConnectorClient']);
    // Every production module, not only the Privy ones (adversary on 601be17: a helper in PrivyAuth.tsx returned the
    // wallet and a new file called .sign on it). `.request` is counted too: it is how a provider is asked anything.
    const seen: string[] = [];
    for (const f of FILES) {
      const sf = parse(f.text, f.path);
      const consts = constsOf(sf);
      const visit = (n: ts.Node) => {
        if (ts.isPropertyAccessExpression(n) && MEMBERS.has(n.name.text)) seen.push(`${f.path}: .${n.name.text}`);
        // Computed names built only from literals count too ('sign' + 'Message', `sign${'Message'}`), in member access
        // and in destructuring ({ 'signMessage': s }, { ['sign' + 'Message']: s }) (adversary on 867c85b).
        if (ts.isElementAccessExpression(n)) {
          const v = fold(n.argumentExpression, consts);
          if (v !== null && MEMBERS.has(v)) seen.push(`${f.path}: .${v}`);
        }
        // A reflective read with a literal key is the same member (Codex ORDER_SIGNING R2 F1: Reflect.get(usePrivy(),
        // 'signMessage') passed): any `.get(target, key)` or `.getOwnPropertyDescriptor(target, key)` call, whatever
        // object it is called on, so an aliased Reflect or Object is counted too.
        if (ts.isCallExpression(n) && n.arguments.length >= 2 && ts.isPropertyAccessExpression(n.expression) && REFLECTIVE_READS.has(n.expression.name.text)) {
          const v = fold(n.arguments[1], consts);
          if (v !== null && MEMBERS.has(v)) seen.push(`${f.path}: .${v}`);
        }
        if (ts.isBindingElement(n)) {
          const key = n.propertyName ?? n.name;
          const v = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : ts.isComputedPropertyName(key) ? fold(key.expression, consts) : null;
          if (v !== null && MEMBERS.has(v)) seen.push(`${f.path}: { ${v} }`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(seen.sort()).toEqual(EXPECTED_WALLET_MEMBERS);
  });

  it('reflective access (Reflect, property descriptors) appears only where listed', () => {
    // Why: a reflective read whose key is not a literal (Reflect.get(wallet, name), Reflect.ownKeys, a descriptor's
    // value) names no member the pin above can see (Codex ORDER_SIGNING R2 F1). Any use of these, aliased or reached by
    // a folded element key, is a reviewed change here. Not covered: walking an object's values at run time
    // (Object.values / Object.entries / for...in) and calling what is found; the pins name members, they do not prove
    // what a program can reach.
    const NAMES = new Set(['Reflect', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors']);
    const seen: string[] = [];
    for (const f of FILES) {
      const sf = parse(f.text, f.path);
      const consts = constsOf(sf);
      const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n) && NAMES.has(n.text)) seen.push(`${f.path}: ${n.text}`);
        if (ts.isElementAccessExpression(n)) {
          const v = fold(n.argumentExpression, consts);
          if (v !== null && NAMES.has(v)) seen.push(`${f.path}: ${v}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(seen.sort()).toEqual([
      'src/db/client.ts: Reflect', // the lazy db client Proxy forwards each property read (prop is the read's own key)
      'src/db/stats-client.ts: Reflect', // the same for the stats client
    ]);
  });

  it('no production module imports a test file', () => {
    // Why: test files are left out of these pins (they mock the very calls pinned here), which holds only while no
    // production module can load one (adversary on 8314c94).
    const bad: string[] = [];
    for (const f of FILES) {
      if (f.path.split('/').includes('__tests__')) continue;
      for (const spec of specifiers(parse(f.text, f.path))) {
        if (spec.split('/').includes('__tests__') || /\.(test|spec)(\.[cm]?[jt]sx?)?$/.test(spec)) bad.push(`${f.path} -> ${spec}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('production code loads scripts only from src/ and scripts/, the roots these pins read', () => {
    // Why: a module outside the scanned roots could hold a signing call no pin sees (Codex ORDER_SIGNING R1 F1). A JSON
    // file holds no code. Bare package names resolve to node_modules (the Privy and wagmi pins cover those packages).
    const bad: string[] = [];
    for (const f of FILES) {
      for (const spec of specifiers(parse(f.text, f.path))) {
        let target: string;
        if (spec.startsWith('@/')) target = join(SRC, spec.slice(2));
        else if (spec.startsWith('.')) target = join(ROOT, f.path, '..', spec);
        else continue;
        if (/\.json$/.test(target)) continue;
        const rel = relative(ROOT, target);
        if (!rel.startsWith(`src/`) && !rel.startsWith(`scripts/`)) bad.push(`${f.path} -> ${spec}`);
      }
    }
    expect(bad.sort()).toEqual(EXPECTED_OUTSIDE_ROOTS);
  });

  it('every import() and require() names its module in the source, apart from the listed dev harness', () => {
    // Why: a load whose module is computed at run time is outside every pin above (adversary on 3fc130c).
    const seen = FILES.flatMap((f) => unfoldedLoads(parse(f.text, f.path)).map((t) => `${f.path}: ${t}`)).sort();
    expect(seen).toEqual(EXPECTED_UNFOLDED_LOADS);
  });

  it('wagmi: signing and sending imports appear only where listed, by name; no namespace, default or re-export', () => {
    // Why: a connected wallet signs or sends through wagmi with no method string (adversary on 3fc130c: signMessage
    // from 'wagmi/actions' and `import * as wagmi` passed the named-import regexes).
    const SIGNING = /sign|send|write|deploy|walletclient|connectorclient/i;
    const seen: string[] = [];
    for (const f of FILES) {
      const sf = parse(f.text, f.path);
      const visit = (n: ts.Node) => {
        if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && /^(wagmi|@wagmi\/)/.test(n.moduleSpecifier.text)) {
          const from = n.moduleSpecifier.text;
          if (ts.isExportDeclaration(n)) seen.push(`${f.path}: ${from} re-export`);
          else {
            const c = n.importClause;
            if (c?.name) seen.push(`${f.path}: ${from} default import`);
            if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) seen.push(`${f.path}: ${from} namespace import`);
            if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) {
              for (const e of c.namedBindings.elements) {
                const name = (e.propertyName ?? e.name).text;
                if (SIGNING.test(name)) seen.push(`${f.path}: ${from} ${name}`);
              }
            }
          }
        }
        if (isLoadCall(n) && n.arguments.length > 0 && /^(wagmi|@wagmi\/)/.test(fold(n.arguments[0], constsOf(sf)) ?? '')) seen.push(`${f.path}: dynamic load of wagmi`);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(seen.sort()).toEqual(EXPECTED_WAGMI_SIGNING);
  });

  it('every order-signing path asserts the exchange release record first', () => {
    // Why (plan 8.1 step 1, 8.2): no record or a different chain or exchange signs nothing, including the wallet path.
    // Read from the syntax tree, not the text (adversary on 6f4ee05: a signer that built `release` from the caller's
    // chain and exchange, with the real call behind a dead `if`, passed a text match). In each signing function:
    // `const release = assertExchangeRelease(...)` is a statement of the function body itself (not inside a branch),
    // it comes before the first await, and the caller's `args.chainId` / `args.exchange` are read nowhere else, so
    // the domain can only come from the record.
    for (const [file, fn] of [['lib/embedded-signer.ts', 'signOrderForSafe'], ['lib/wallet-order-signer.ts', 'signOrderForWallet']]) {
      const sf = parse(readFileSync(join(SRC, file), 'utf8'), file);
      const decl = sf.statements.find((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === fn);
      expect(decl?.body, `${file}: ${fn}`).toBeTruthy();
      const body = decl!.body!.statements;
      const at = body.findIndex((st) => ts.isVariableStatement(st) && st.declarationList.declarations.some((d) =>
        ts.isIdentifier(d.name) && d.name.text === 'release' && !!d.initializer && ts.isCallExpression(d.initializer) &&
        ts.isIdentifier(d.initializer.expression) && d.initializer.expression.text === 'assertExchangeRelease'));
      expect(at, `${file}: ${fn} declares release = assertExchangeRelease(...) in its own body`).toBeGreaterThan(-1);
      const hasAwait = (n: ts.Node): boolean => ts.isAwaitExpression(n) || (!ts.isFunctionLike(n) && (ts.forEachChild(n, hasAwait) ?? false));
      expect(body.slice(0, at).some(hasAwait), `${file}: ${fn} awaits before the release check`).toBe(false);
      const callerReads: string[] = [];
      const visit = (n: ts.Node, inCheck: boolean) => {
        if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'args' && ['chainId', 'exchange'].includes(n.name.text) && !inCheck) callerReads.push(n.getText(sf));
        ts.forEachChild(n, (c) => visit(c, inCheck || c === body[at]));
      };
      for (const st of body) visit(st, st === body[at]);
      expect(callerReads, `${file}: ${fn} reads the caller's chain or exchange outside the release check`).toEqual([]);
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
