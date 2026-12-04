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
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules') out.push(...allScripts(p));
    } else if (SCRIPT.test(name)) {
      out.push(p);
    }
  }
  return out;
}
const SCRIPTS = allScripts(SRC);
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
/// The module specifiers a file loads: static import and export-from, import() and require() with a literal.
function specifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) out.push(n.moduleReference.expression.text);
    if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0])) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require')) out.push(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
/// Every string the program can see as written: each literal's value (escapes resolved), and every `+` chain of
/// literals folded into one string (adversary on db8aea6: '\u0070ersonal_sign' and 'personal_' + 'sign' passed a scan
/// of the printed source). Each is appended quoted, so the pins below match it as a literal.
function literalValues(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const fold = (n: ts.Expression): string | null => {
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isParenthesizedExpression(n)) return fold(n.expression);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = fold(n.left);
      const r = l === null ? null : fold(n.right);
      return l === null || r === null ? null : l + r;
    }
    if (ts.isTemplateExpression(n)) {
      let t = n.head.text;
      for (const span of n.templateSpans) {
        const v = fold(span.expression);
        if (v === null) return null;
        t += v + span.literal.text;
      }
      return t;
    }
    return null;
  };
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isBinaryExpression(n) || ts.isTemplateExpression(n)) {
      const v = fold(n as ts.Expression);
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
/// code, wallet creation, the sign-in proof message); privy-server.ts: server-side session checks.
const EXPECTED_PRIVY = [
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

/// Privy's signing and sending members used in those files (the pin below), each already pinned above for its reason.
const EXPECTED_PRIVY_MEMBERS = [
  'src/app/dev/privy-matrix/Harness.tsx: .getEthereumProvider', // dev pages only
  'src/app/dev/privy-matrix/Harness.tsx: { exportWallet }', // dev pages only
  'src/components/PrivyAuth.tsx: .getEthereumProvider', // EmbeddedSignerBridge: hands the provider to embedded-signer.ts
  'src/components/PrivyAuth.tsx: { exportWallet }', // EmbeddedActionsProvider.exportKey: clears MFA, then exports
  'src/components/signin/PrivyEmailBridge.tsx: { signMessage }', // useSignMessage: the sign-in proof message only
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

  it('in the modules that import Privy, its signing and sending members appear only where listed', () => {
    // Why: usePrivy() and useWallets() are allowed imports, and their results sign or send with no method string
    // (adversary on b5658b3: usePrivy().sendTransaction, usePrivy().signMessage and wallet.sign(m) added to
    // PrivyAuth.tsx passed). Read from the syntax tree (member accesses and destructured names), so prose such as
    // "sign in" is not counted.
    const MEMBERS = new Set(['sign', 'signMessage', 'signTransaction', 'sendTransaction', 'signTypedData', 'signAuthorization', 'sign7702Authorization', 'signRawHash', 'signHash', 'exportWallet', 'getEthereumProvider']);
    const privyFiles = new Set(EXPECTED_PRIVY.map((e) => e.split(':')[0]));
    const seen: string[] = [];
    for (const f of FILES.filter((x) => privyFiles.has(x.path))) {
      const sf = parse(f.text, f.path);
      const visit = (n: ts.Node) => {
        if (ts.isPropertyAccessExpression(n) && MEMBERS.has(n.name.text)) seen.push(`${f.path}: .${n.name.text}`);
        if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && MEMBERS.has(n.argumentExpression.text)) seen.push(`${f.path}: .${n.argumentExpression.text}`);
        if (ts.isBindingElement(n)) {
          const key = n.propertyName ?? n.name;
          if (ts.isIdentifier(key) && MEMBERS.has(key.text)) seen.push(`${f.path}: { ${key.text} }`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(seen.sort()).toEqual(EXPECTED_PRIVY_MEMBERS);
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
