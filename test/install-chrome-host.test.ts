import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../src/errors.ts';
import { FRAME_PREFIX_BYTES, decodePrefix, encodeFrame } from '../src/host/framing.ts';
import {
  CHROME_HOSTS_DIR_DARWIN,
  DATA_DIR_NAME,
  HOST_DESCRIPTION,
  HOST_NAME,
  INSTALL_USAGE,
  InstallError,
  MANIFEST_FILE,
  UsageError,
  WRAPPER_FILE,
  chooseNodePath,
  chromeHostsDir,
  dataDir,
  defaultHostPath,
  parseInstallArgs,
  renderManifest,
  renderWrapper,
  runInstallChromeHost,
  type InstallDeps,
} from '../src/install/chrome-host.ts';
import {
  EXTENSION_ID_PATTERN,
  FIXED_EXTENSION_ID,
  defaultManifestPath,
  extensionIdFromKey,
  readExtensionKey,
} from '../src/install/extension-id.ts';
import { DIST_INDEX, NO_CLIPBOARD_PATH } from './helpers/client.ts';

/**
 * The install suite (D032, D033 suite 3): `dist/index.js install-chrome-host`
 * through the real binary with HOME, XDG_DATA_HOME and the hosts directory
 * redirected into a fresh temp dir per case (removed in `t.after`), plus the
 * pure pieces as unit cases. Nothing is ever written under the developer's
 * HOME, `~/.local/share` or `~/Library`: `runCli` refuses the real HOME.
 * Case d spawns the written wrapper directly with a `status` frame, which
 * proves the baked-in node and host paths without Chrome. Cases l and m run a
 * copy of `dist/` laid out like the npx cache and like a global npm prefix
 * (`layoutCopy`) to prove the `_npx` refusal, the derived extension id and the
 * extension directory the report names through the real binary.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST_HOST = join(ROOT, 'dist', 'host', 'index.js');
const EXTENSION_DIR = join(ROOT, 'extension');
const MANIFEST = join(EXTENSION_DIR, 'manifest.json');
/** What the npm package ships of `extension/` (the `files` list of package.json; test/package.test.ts pins the pack list). */
const PACKED_EXTENSION = ['manifest.json', 'popup.html', 'popup.css', 'dist'] as const;
/**
 * The id Chrome derives from the fixed `key` committed in extension/manifest.json.
 * T05 writes the same id into README and the manual UAT confirms
 * chrome://extensions shows it after loading extension/ unpacked.
 */
const EXPECTED_EXTENSION_ID = 'ohehjffajkjjoiafecjhebejcdbpjiji';
/** A syntactically valid id that is not the committed one, for the explicit-flag cases. */
const OTHER_ID = 'abcdefghijklmnopabcdefghijklmnop';
const ORIGIN = `chrome-extension://${OTHER_ID}/`;
const LABELS = ['wrapper', 'manifest', 'node', 'host', 'extension id', 'next'] as const;

assert.match(EXPECTED_EXTENSION_ID, EXTENSION_ID_PATTERN);
assert.match(OTHER_ID, EXTENSION_ID_PATTERN);
assert.notEqual(OTHER_ID, EXPECTED_EXTENSION_ID);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A fresh temp root for one case: HOME, XDG_DATA_HOME and the hosts dir live inside it; removed with the test. */
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run `dist/index.js <args>` (or another `index.js`, see `layoutCopy`) with
 * HOME = tmp, XDG_DATA_HOME = tmp/data and the given PATH, stdin closed at
 * once. Refuses to run under the real HOME.
 */
function runCli(tmp: string, args: readonly string[], pathVar: string = NO_CLIPBOARD_PATH, indexPath: string = DIST_INDEX): CliRun {
  const env: Record<string, string> = { HOME: tmp, XDG_DATA_HOME: join(tmp, 'data'), PATH: pathVar };
  assert.notEqual(env.HOME, process.env.HOME, 'the install suite must never run under the real HOME');
  assert.ok(env.HOME.startsWith(tmpdir()) || env.HOME.startsWith('/private'), `HOME must be a temp dir, got ${env.HOME}`);
  const result = spawnSync(process.execPath, [indexPath, ...args], { env, encoding: 'utf8', input: '', timeout: 20_000 });
  assert.equal(result.error, undefined, `spawn failed: ${String(result.error)}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** `install-chrome-host --hosts-dir <tmp>/hosts <more>`. */
function installArgs(tmp: string, ...more: string[]): string[] {
  return ['install-chrome-host', '--hosts-dir', join(tmp, 'hosts'), ...more];
}

function wrapperOf(tmp: string): string {
  return join(tmp, 'data', DATA_DIR_NAME, WRAPPER_FILE);
}

function manifestOf(tmp: string): string {
  return join(tmp, 'hosts', MANIFEST_FILE);
}

/** A PATH whose first entry holds a `node` symlink to the running binary, then `/bin` only. */
function symlinkedNodePath(tmp: string): { pathVar: string; nodeLink: string } {
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  const nodeLink = join(bin, 'node');
  symlinkSync(process.execPath, nodeLink);
  return { pathVar: `${bin}:${NO_CLIPBOARD_PATH}`, nodeLink };
}

/**
 * The built package copied to `tmp/<segments>/node_modules/sidequest-mcp`, the
 * shape of a global install (`<prefix>/lib/node_modules/...`) and of the npx
 * cache (`<cache>/_npx/<hash>/node_modules/...`): `dist/`, package.json
 * (dist/config.js requires `../package.json` on load, and an installed package
 * always has it), the packed part of `extension/`, and the two runtime dependencies
 * symlinked into the layout's `node_modules` from the repo's (their own
 * imports resolve from the symlink targets' real paths). Returns the copy's
 * `dist/index.js`; everything lives under `tmp` and goes with it.
 */
function layoutCopy(tmp: string, ...segments: string[]): string {
  const modules = join(tmp, ...segments, 'node_modules');
  const pkgDir = join(modules, 'sidequest-mcp');
  mkdirSync(pkgDir, { recursive: true });
  cpSync(join(ROOT, 'dist'), join(pkgDir, 'dist'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(pkgDir, 'package.json'));
  for (const entry of PACKED_EXTENSION) {
    cpSync(join(EXTENSION_DIR, entry), join(pkgDir, 'extension', entry), { recursive: true });
  }
  for (const dep of ['@modelcontextprotocol', 'zod']) {
    symlinkSync(join(ROOT, 'node_modules', dep), join(modules, dep));
  }
  return join(pkgDir, 'dist', 'index.js');
}

/** Non-empty stdout lines. */
function lines(text: string): string[] {
  return text.split('\n').filter((line) => line.length > 0);
}

/** The success report: six labelled lines in order, with the paths and the id pinned. */
function expectReport(run: CliRun, tmp: string, nodePath: string, extensionId: string): void {
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stderr, '', 'a clean install prints nothing on stderr');
  const out = lines(run.stdout);
  assert.deepEqual(
    out.map((line) => line.slice(0, line.indexOf(':'))),
    [...LABELS],
    run.stdout,
  );
  assert.equal(out[0], `wrapper: ${wrapperOf(tmp)}`);
  assert.equal(out[1], `manifest: ${manifestOf(tmp)}`);
  assert.equal(out[2], `node: ${nodePath}`);
  assert.equal(out[3], `host: ${DIST_HOST}`);
  assert.equal(out[4], `extension id: ${extensionId}`);
  assert.ok(out[5]?.includes('chrome://extensions'), out[5]);
  assert.ok(out[5]?.includes(`choose ${EXTENSION_DIR};`), out[5]);
}

interface HostManifest {
  name: string;
  description: string;
  path: string;
  type: string;
  allowed_origins: string[];
}

/** The host manifest at `path` parsed, with exactly the five fields and one origin for `extensionId`. */
function expectManifest(path: string, wrapperPath: string, extensionId: string): HostManifest {
  const text = readFileSync(path, 'utf8');
  assert.ok(text.endsWith('}\n'), 'pretty JSON with a trailing newline');
  const manifest = JSON.parse(text) as HostManifest;
  assert.deepEqual(Object.keys(manifest).sort(), ['allowed_origins', 'description', 'name', 'path', 'type']);
  assert.equal(manifest.name, HOST_NAME);
  assert.equal(manifest.description, HOST_DESCRIPTION);
  assert.equal(manifest.path, wrapperPath);
  assert.equal(manifest.type, 'stdio');
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionId}/`]);
  assert.equal(statSync(path).mode & 0o777, 0o644, 'manifest mode');
  return manifest;
}

/** The wrapper at `path`: executable, `#!/bin/sh`, exactly `exec "<node>" "<host>" "$@"`. */
function expectWrapper(path: string, nodePath: string): string {
  assert.doesNotThrow(() => accessSync(path, constants.X_OK), `${path} must be executable`);
  assert.equal(statSync(path).mode & 0o777, 0o755, 'wrapper mode');
  const text = readFileSync(path, 'utf8');
  const wrapperLines = text.split('\n');
  assert.equal(wrapperLines[0], '#!/bin/sh');
  assert.equal(wrapperLines.length, 4, `shebang, comment, exec and a trailing newline: ${JSON.stringify(text)}`);
  assert.ok(wrapperLines[1]?.startsWith('# '), 'second line is a comment');
  assert.equal(wrapperLines[2], `exec "${nodePath}" "${DIST_HOST}" "$@"`);
  assert.equal(wrapperLines[3], '');
  return text;
}

/** Every frame in `stdout`, in order; a dangling prefix or a short body fails the case. */
function decodeFrames(stdout: Buffer): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  let offset = 0;
  while (offset < stdout.length) {
    assert.ok(stdout.length - offset >= FRAME_PREFIX_BYTES, `dangling ${stdout.length - offset} byte(s)`);
    const length = decodePrefix(stdout.subarray(offset, offset + FRAME_PREFIX_BYTES));
    const start = offset + FRAME_PREFIX_BYTES;
    assert.ok(start + length <= stdout.length, `frame declares ${length} bytes but only ${stdout.length - start} follow`);
    frames.push(JSON.parse(stdout.subarray(start, start + length).toString('utf8')) as Record<string, unknown>);
    offset = start + length;
  }
  return frames;
}

/** In-process deps with captured sinks; `platform` and `hostsDir`-less runs resolve against `env` only. */
function fakeDeps(tmp: string, overrides: Partial<InstallDeps> = {}): InstallDeps & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    env: { HOME: tmp, XDG_DATA_HOME: join(tmp, 'data'), PATH: NO_CLIPBOARD_PATH },
    platform: 'darwin',
    execPath: process.execPath,
    hostPath: DIST_HOST,
    manifestPath: MANIFEST,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...overrides,
    out,
    err,
  };
}

/** An injected realpath over a fixed map; anything else throws ENOENT like the real one. */
function realpathOf(map: Record<string, string>): (path: string) => string {
  return (path) => {
    const resolved = map[path];
    if (resolved === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return resolved;
  };
}

// ---------------------------------------------------------------------------
// Unit: extension id derivation
// ---------------------------------------------------------------------------

test('extensionIdFromKey on the committed manifest key is the pinned 32-letter id, deterministically', () => {
  const key = readExtensionKey(MANIFEST);
  const id = extensionIdFromKey(key);
  assert.match(id, EXTENSION_ID_PATTERN);
  assert.equal(id.length, 32);
  assert.equal(id, EXPECTED_EXTENSION_ID);
  assert.equal(extensionIdFromKey(key), id, 'deterministic');
  assert.equal(defaultManifestPath(), MANIFEST, 'defaultManifestPath resolves to the repo manifest from src/install/');
  // The built-in default for a package install (no manifest on disk) can never drift from the committed key.
  assert.equal(FIXED_EXTENSION_ID, EXPECTED_EXTENSION_ID);
  assert.match(FIXED_EXTENSION_ID, EXTENSION_ID_PATTERN);
  assert.equal(id, FIXED_EXTENSION_ID);
});

test('extensionIdFromKey follows the documented derivation (sha256 hex prefix shifted a-p) on a known vector', () => {
  const key = readExtensionKey(MANIFEST);
  const der = Buffer.from(key, 'base64');
  assert.equal(der[0], 0x30, 'the committed key is a DER SEQUENCE');
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  const expected = [...hex].map((digit) => 'abcdefghijklmnop'[parseInt(digit, 16)]).join('');
  assert.equal(extensionIdFromKey(key), expected);
});

test('a freshly generated RSA key yields a different id that still matches the pattern', () => {
  // Only the public half is ever exported; the private KeyObject is dropped with the scope.
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const id = extensionIdFromKey(der.toString('base64'));
  assert.match(id, EXTENSION_ID_PATTERN);
  assert.notEqual(id, EXPECTED_EXTENSION_ID);
});

test('extensionIdFromKey rejects an empty key and a key that is not DER', () => {
  for (const bad of ['', 'AAAA', Buffer.from('not a key').toString('base64')]) {
    assert.throws(() => extensionIdFromKey(bad), (err: unknown) => err instanceof ConfigError && /DER SubjectPublicKeyInfo/.test(err.message), JSON.stringify(bad));
  }
});

test('readExtensionKey: a missing file, invalid JSON and a manifest without key are ConfigErrors naming the path', (t) => {
  const tmp = scratch(t);
  const missing = join(tmp, 'nope', 'manifest.json');
  assert.throws(() => readExtensionKey(missing), (err: unknown) => err instanceof ConfigError && err.message.includes(missing) && err.message.includes('ENOENT'));
  const broken = join(tmp, 'broken.json');
  writeFileSync(broken, '{ not json');
  assert.throws(() => readExtensionKey(broken), (err: unknown) => err instanceof ConfigError && err.message.includes(broken) && /not valid JSON/.test(err.message));
  const keyless = join(tmp, 'keyless.json');
  writeFileSync(keyless, JSON.stringify({ manifest_version: 3 }));
  assert.throws(() => readExtensionKey(keyless), (err: unknown) => err instanceof ConfigError && err.message.includes(keyless) && /no "key"/.test(err.message));
  const emptyKey = join(tmp, 'empty-key.json');
  writeFileSync(emptyKey, JSON.stringify({ key: '' }));
  assert.throws(() => readExtensionKey(emptyKey), ConfigError);
  const arrayManifest = join(tmp, 'array.json');
  writeFileSync(arrayManifest, '[]');
  assert.throws(() => readExtensionKey(arrayManifest), ConfigError);
});

// ---------------------------------------------------------------------------
// Unit: node path choice
// ---------------------------------------------------------------------------

test('chooseNodePath picks the first PATH candidate whose realpath is the running node', () => {
  const realpath = realpathOf({
    '/exec/node': '/real/node',
    '/b/node': '/real/node',
    '/c/node': '/real/node',
  });
  assert.equal(chooseNodePath('/a:/b:/c', '/exec/node', realpath), '/b/node');
});

test('chooseNodePath skips candidates whose realpath throws and candidates that resolve elsewhere', () => {
  const realpath = realpathOf({
    '/exec/node': '/real/node',
    '/other/node': '/somewhere/else/node',
    '/c/node': '/real/node',
  });
  assert.equal(chooseNodePath('/missing:/other:/c', '/exec/node', realpath), '/c/node');
});

test('chooseNodePath falls back to execPath when no candidate matches, PATH is empty or unset, or execPath cannot be resolved', () => {
  const realpath = realpathOf({ '/exec/node': '/real/node', '/other/node': '/elsewhere/node' });
  assert.equal(chooseNodePath('/other:/missing', '/exec/node', realpath), '/exec/node');
  assert.equal(chooseNodePath('', '/exec/node', realpath), '/exec/node');
  assert.equal(chooseNodePath(undefined, '/exec/node', realpath), '/exec/node');
  assert.equal(chooseNodePath('/b', '/gone/node', realpathOf({ '/b/node': '/real/node' })), '/gone/node');
});

test('chooseNodePath ignores relative and empty PATH entries (a relative node path would break the wrapper)', () => {
  const realpath = realpathOf({ '/exec/node': '/real/node', 'rel/node': '/real/node', '/abs/node': '/real/node' });
  assert.equal(chooseNodePath('rel::/abs', '/exec/node', realpath), '/abs/node');
  assert.equal(chooseNodePath('rel:', '/exec/node', realpath), '/exec/node');
});

test('chooseNodePath with the real realpath: a symlink to process.execPath on PATH wins over the Cellar-style execPath', (t) => {
  const tmp = scratch(t);
  const { pathVar, nodeLink } = symlinkedNodePath(tmp);
  assert.equal(chooseNodePath(pathVar, process.execPath), nodeLink);
  assert.equal(chooseNodePath(NO_CLIPBOARD_PATH, process.execPath), process.execPath);
});

// ---------------------------------------------------------------------------
// Unit: argument parsing
// ---------------------------------------------------------------------------

test('parseInstallArgs accepts the three flags in any order and defaults to install with no id and no hosts dir', () => {
  assert.deepEqual(parseInstallArgs([]), { uninstall: false });
  assert.deepEqual(parseInstallArgs(['--extension-id', OTHER_ID, '--hosts-dir', '/h', '--uninstall']), {
    extensionId: OTHER_ID,
    hostsDir: '/h',
    uninstall: true,
  });
  assert.deepEqual(parseInstallArgs(['--uninstall', '--hosts-dir', '/h', '--extension-id', OTHER_ID]), {
    extensionId: OTHER_ID,
    hostsDir: '/h',
    uninstall: true,
  });
  assert.deepEqual(parseInstallArgs(['--hosts-dir', '/h']), { hostsDir: '/h', uninstall: false });
});

test('parseInstallArgs rejects unknown flags, missing values, repeated flags, malformed ids and a relative hosts dir', () => {
  const usage = (argv: string[], re: RegExp) =>
    assert.throws(() => parseInstallArgs(argv), (err: unknown) => err instanceof UsageError && re.test(err.message), argv.join(' '));
  usage(['--bogus'], /unknown argument "--bogus"/);
  usage(['install'], /unknown argument "install"/);
  usage(['--extension-id'], /--extension-id needs a value/);
  usage(['--extension-id', '--uninstall'], /--extension-id needs a value/);
  usage(['--hosts-dir'], /--hosts-dir needs a value/);
  usage(['--uninstall', '--uninstall'], /--uninstall given twice/);
  usage(['--extension-id', OTHER_ID, '--extension-id', OTHER_ID], /--extension-id given twice/);
  usage(['--hosts-dir', '/a', '--hosts-dir', '/b'], /--hosts-dir given twice/);
  usage(['--extension-id', 'ABC'], /invalid extension id "ABC"/);
  usage(['--extension-id', OTHER_ID.slice(0, 31)], /invalid extension id/);
  usage(['--extension-id', `${OTHER_ID}a`], /invalid extension id/);
  usage(['--extension-id', `${OTHER_ID.slice(0, 31)}q`], /invalid extension id/);
  usage(['--extension-id', OTHER_ID.toUpperCase()], /invalid extension id/);
  usage(['--hosts-dir', 'relative/dir'], /--hosts-dir must be an absolute directory, got "relative\/dir"/);
  usage(['--hosts-dir', '~/hosts'], /must be an absolute directory/);
});

// ---------------------------------------------------------------------------
// Unit: directories
// ---------------------------------------------------------------------------

test('dataDir prefers an absolute XDG_DATA_HOME, ignores a relative one, falls back to HOME/.local/share and errors naming HOME', () => {
  assert.equal(dataDir({ XDG_DATA_HOME: '/xdg', HOME: '/home/u' }), `/xdg/${DATA_DIR_NAME}`);
  assert.equal(dataDir({ XDG_DATA_HOME: 'relative', HOME: '/home/u' }), `/home/u/.local/share/${DATA_DIR_NAME}`);
  assert.equal(dataDir({ XDG_DATA_HOME: '', HOME: '/home/u' }), `/home/u/.local/share/${DATA_DIR_NAME}`);
  assert.equal(dataDir({ HOME: '/home/u' }), `/home/u/.local/share/${DATA_DIR_NAME}`);
  assert.throws(() => dataDir({}), (err: unknown) => err instanceof InstallError && /HOME is not set/.test(err.message));
  assert.throws(() => dataDir({ HOME: '' }), (err: unknown) => err instanceof InstallError && /HOME is not set/.test(err.message));
  assert.throws(() => dataDir({ HOME: 'rel' }), (err: unknown) => err instanceof InstallError && /HOME is "rel", not an absolute path/.test(err.message));
});

test('chromeHostsDir: the override wins on any platform, darwin resolves under HOME/Library, anything else is an error naming the platform', () => {
  assert.equal(chromeHostsDir({}, 'linux', '/custom/hosts'), '/custom/hosts');
  assert.equal(chromeHostsDir({ HOME: '/home/u' }, 'darwin'), join('/home/u', ...CHROME_HOSTS_DIR_DARWIN));
  assert.equal(chromeHostsDir({ HOME: '/home/u' }, 'darwin'), '/home/u/Library/Application Support/Google/Chrome/NativeMessagingHosts');
  for (const platform of ['linux', 'win32', 'freebsd']) {
    assert.throws(
      () => chromeHostsDir({ HOME: '/home/u' }, platform),
      (err: unknown) =>
        err instanceof InstallError &&
        err.message.includes(`unsupported platform "${platform}"`) &&
        err.message.includes('only Google Chrome on macOS is supported in this version') &&
        err.message.includes('--hosts-dir <dir>'),
      platform,
    );
  }
  assert.throws(() => chromeHostsDir({}, 'darwin'), (err: unknown) => err instanceof InstallError && /HOME is not set/.test(err.message));
});

// ---------------------------------------------------------------------------
// Unit: renderers
// ---------------------------------------------------------------------------

test('renderWrapper starts with #!/bin/sh, carries one comment and exec "<node>" "<host>" "$@" with a trailing newline', () => {
  const text = renderWrapper('/opt/homebrew/bin/node', '/repo/dist/host/index.js');
  const wrapperLines = text.split('\n');
  assert.equal(wrapperLines[0], '#!/bin/sh');
  assert.ok(wrapperLines[1]?.startsWith('# '), 'comment line');
  assert.ok(wrapperLines[1]?.includes('install-chrome-host') && wrapperLines[1]?.includes('PATH'), wrapperLines[1]);
  assert.equal(wrapperLines[2], 'exec "/opt/homebrew/bin/node" "/repo/dist/host/index.js" "$@"');
  assert.deepEqual(wrapperLines.slice(3), ['']);
  assert.ok(text.includes('exec "/opt/homebrew/bin/node" "/repo/dist/host/index.js" "$@"'));
});

test('renderWrapper escapes the characters sh expands inside double quotes', () => {
  const text = renderWrapper('/odd path/$HOME/node', '/re"po/`x`/host.js');
  assert.ok(text.includes('exec "/odd path/\\$HOME/node" "/re\\"po/\\`x\\`/host.js" "$@"'), text);
});

test('renderManifest is pretty JSON with a trailing newline, the five fields and exactly one origin', () => {
  const text = renderManifest('/data/chrome-host.sh', OTHER_ID);
  assert.ok(text.endsWith('\n'));
  assert.ok(text.includes('\n  "name": '), 'two-space indentation');
  const manifest = JSON.parse(text) as HostManifest;
  assert.deepEqual(Object.keys(manifest), ['name', 'description', 'path', 'type', 'allowed_origins']);
  assert.deepEqual(manifest, {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: '/data/chrome-host.sh',
    type: 'stdio',
    allowed_origins: [ORIGIN],
  });
  assert.equal(manifest.allowed_origins.length, 1);
});

test('the constants the command and the extension share', () => {
  assert.equal(HOST_NAME, 'com.harveyloop.sidequest_mcp');
  assert.equal(MANIFEST_FILE, 'com.harveyloop.sidequest_mcp.json');
  assert.equal(WRAPPER_FILE, 'chrome-host.sh');
  assert.equal(DATA_DIR_NAME, 'sidequest-mcp');
  assert.equal(INSTALL_USAGE, 'sidequest-mcp install-chrome-host [--extension-id <id>] [--hosts-dir <dir>] [--uninstall]');
  assert.equal(defaultHostPath(), join(ROOT, 'src', 'host', 'index.js'), 'from src/install/ the default host path is the sibling host dir (dist/install/ -> dist/host/)');
});

// ---------------------------------------------------------------------------
// Unit: runInstallChromeHost with injected deps (error paths without a process)
// ---------------------------------------------------------------------------

test('runInstallChromeHost: a usage error exits 2 with the usage on stderr, nothing on stdout and nothing written', (t) => {
  const tmp = scratch(t);
  const deps = fakeDeps(tmp);
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--extension-id', 'nope'], deps), 2);
  assert.deepEqual(deps.out, []);
  assert.equal(deps.err.length, 2);
  assert.match(deps.err[0] ?? '', /^error: invalid extension id "nope"/);
  assert.equal(deps.err[1], `usage: ${INSTALL_USAGE}`);
  assert.deepEqual(readdirSync(tmp), []);
});

test('runInstallChromeHost: an unsupported platform exits 1 naming it and writes nothing, even with a valid id', (t) => {
  const tmp = scratch(t);
  const deps = fakeDeps(tmp, { platform: 'linux' });
  assert.equal(runInstallChromeHost(['--extension-id', OTHER_ID], deps), 1);
  assert.deepEqual(deps.out, []);
  assert.equal(deps.err.length, 1);
  assert.match(deps.err[0] ?? '', /^error: unsupported platform "linux"/);
  assert.deepEqual(readdirSync(tmp), []);
});

test('runInstallChromeHost: a missing HOME exits 1 naming HOME and writes nothing', (t) => {
  const tmp = scratch(t);
  const deps = fakeDeps(tmp, { env: { PATH: NO_CLIPBOARD_PATH } });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts')], deps), 1);
  assert.deepEqual(deps.out, []);
  assert.match(deps.err[0] ?? '', /^error: HOME is not set/);
  assert.deepEqual(readdirSync(tmp), []);
});

test('runInstallChromeHost: without --extension-id, an extension manifest that is present but has no key (or is not JSON) exits 1 saying to pass --extension-id; a present manifest stays authoritative', (t) => {
  const tmp = scratch(t);
  for (const [name, text] of [
    ['broken-manifest.json', '{}'],
    ['not-json-manifest.json', '{ not json'],
  ] as const) {
    const broken = join(tmp, name);
    writeFileSync(broken, text);
    const deps = fakeDeps(tmp, { manifestPath: broken });
    assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts')], deps), 1, name);
    assert.deepEqual(deps.out, []);
    assert.equal(deps.err.length, 1);
    assert.ok(deps.err[0]?.startsWith('error: '), deps.err[0]);
    assert.ok(deps.err[0]?.includes(broken), 'names the manifest path');
    assert.ok(deps.err[0]?.includes('pass --extension-id <id>'), deps.err[0]);
    assert.ok(!deps.err[0]?.includes(FIXED_EXTENSION_ID), 'a broken manifest is never silently replaced by the fixed id');
    assert.ok(!existsSync(join(tmp, 'data')) && !existsSync(join(tmp, 'hosts')), 'nothing written');
  }
});

test('runInstallChromeHost: a copy with no extension manifest on disk uses the fixed extension id, and the next line says how to get the extension', (t) => {
  const tmp = scratch(t);
  const hostPath = join(tmp, 'prefix', 'lib', 'node_modules', 'sidequest-mcp', 'dist', 'host', 'index.js');
  mkdirSync(dirname(hostPath), { recursive: true });
  writeFileSync(hostPath, '');
  const absent = join(tmp, 'absent.json');
  assert.ok(!existsSync(absent));
  const deps = fakeDeps(tmp, { hostPath, manifestPath: absent });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts')], deps), 0);
  assert.deepEqual(deps.err, [], 'nothing on stderr');
  expectManifest(manifestOf(tmp), wrapperOf(tmp), FIXED_EXTENSION_ID);
  assert.ok(readFileSync(wrapperOf(tmp), 'utf8').includes(`"${hostPath}"`), 'the wrapper bakes the global-install host path');
  assert.equal(deps.out.length, 6);
  assert.equal(deps.out[3], `host: ${hostPath}`);
  assert.equal(deps.out[4], `extension id: ${FIXED_EXTENSION_ID}`);
  assert.ok(deps.out[5]?.startsWith('next: this copy has no extension/ directory'), deps.out[5]);
  assert.ok(deps.out[5]?.includes('npm install -g sidequest-mcp'), deps.out[5]);
});

test('runInstallChromeHost: a host path under the npx cache is refused before anything is written, even with a valid --extension-id', (t) => {
  const tmp = scratch(t);
  const hostPath = join(tmp, '.npm', '_npx', '0123456789abcdef', 'node_modules', 'sidequest-mcp', 'dist', 'host', 'index.js');
  const deps = fakeDeps(tmp, { hostPath });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--extension-id', OTHER_ID], deps), 1);
  assert.deepEqual(deps.out, []);
  assert.equal(deps.err.length, 1, deps.err.join('\n'));
  assert.ok(deps.err[0]?.startsWith('error: '), deps.err[0]);
  assert.ok(deps.err[0]?.includes(hostPath), 'names the host path it runs from');
  assert.ok(deps.err[0]?.includes('npm install -g sidequest-mcp'), deps.err[0]);
  assert.ok(!deps.err[0]?.includes('\n'), 'one line');
  assert.ok(!existsSync(join(tmp, 'data')) && !existsSync(join(tmp, 'hosts')), 'nothing written');
  assert.deepEqual(readdirSync(tmp), []);
});

test('runInstallChromeHost: a path that merely contains "_npx" inside a segment is not the npx cache (the test is a whole segment)', (t) => {
  const tmp = scratch(t);
  const hostPath = join(tmp, 'my_npx_tools', 'sidequest-mcp', 'dist', 'host', 'index.js');
  mkdirSync(dirname(hostPath), { recursive: true });
  writeFileSync(hostPath, '');
  const deps = fakeDeps(tmp, { hostPath });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--extension-id', OTHER_ID], deps), 0);
  assert.deepEqual(deps.err, []);
  expectManifest(manifestOf(tmp), wrapperOf(tmp), OTHER_ID);
});

test('runInstallChromeHost --uninstall still works from the npx cache (it bakes nothing)', (t) => {
  const tmp = scratch(t);
  const hostPath = join(tmp, '.npm', '_npx', '0123456789abcdef', 'node_modules', 'sidequest-mcp', 'dist', 'host', 'index.js');
  const deps = fakeDeps(tmp, { hostPath });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--uninstall'], deps), 0);
  assert.deepEqual(deps.err, []);
  assert.deepEqual(deps.out, [`absent: ${wrapperOf(tmp)}`, `absent: ${manifestOf(tmp)}`]);
  assert.deepEqual(readdirSync(tmp), [], 'uninstall creates nothing');
});

test('runInstallChromeHost: with --extension-id the extension manifest is not needed', (t) => {
  const tmp = scratch(t);
  const deps = fakeDeps(tmp, { manifestPath: join(tmp, 'absent.json') });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--extension-id', OTHER_ID], deps), 0);
  assert.deepEqual(deps.err, []);
  expectManifest(manifestOf(tmp), wrapperOf(tmp), OTHER_ID);
});

test('runInstallChromeHost: a missing host build is a stderr warning, not a failure (the wrapper still points at the future path)', (t) => {
  const tmp = scratch(t);
  const hostPath = join(tmp, 'not-built', 'dist', 'host', 'index.js');
  const deps = fakeDeps(tmp, { hostPath });
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--extension-id', OTHER_ID], deps), 0);
  assert.equal(deps.err.length, 1);
  assert.match(deps.err[0] ?? '', /^warning: .*does not exist yet; run npm run build/);
  assert.ok(deps.err[0]?.includes(hostPath));
  assert.ok(readFileSync(wrapperOf(tmp), 'utf8').includes(`"${hostPath}"`));
});

test('runInstallChromeHost: an unwritable hosts dir exits 1 naming the path (EACCES) and leaves no temp file', { skip: process.getuid?.() === 0 ? 'root ignores file modes' : false }, (t) => {
  const tmp = scratch(t);
  const readOnly = join(tmp, 'readonly');
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o500);
  t.after(() => existsSync(readOnly) && chmodSync(readOnly, 0o700));
  const hostsDir = join(readOnly, 'hosts');
  const deps = fakeDeps(tmp);
  assert.equal(runInstallChromeHost(['--hosts-dir', hostsDir, '--extension-id', OTHER_ID], deps), 1);
  assert.deepEqual(deps.out, []);
  assert.equal(deps.err.length, 1);
  assert.match(deps.err[0] ?? '', /^error: cannot create .*EACCES/);
  assert.ok(deps.err[0]?.includes(hostsDir), deps.err[0]);
  assert.deepEqual(readdirSync(readOnly), []);
  // The wrapper dir was created first and must hold no temp leftovers either.
  assert.ok(!existsSync(wrapperOf(tmp)), 'the wrapper is written only after both directories exist');
});

test('runInstallChromeHost: a read-only hosts dir that already exists fails on the file write naming the manifest path', { skip: process.getuid?.() === 0 ? 'root ignores file modes' : false }, (t) => {
  const tmp = scratch(t);
  const hostsDir = join(tmp, 'hosts');
  mkdirSync(hostsDir);
  chmodSync(hostsDir, 0o500);
  t.after(() => existsSync(hostsDir) && chmodSync(hostsDir, 0o700));
  const deps = fakeDeps(tmp);
  assert.equal(runInstallChromeHost(['--hosts-dir', hostsDir, '--extension-id', OTHER_ID], deps), 1);
  assert.deepEqual(deps.out, []);
  assert.match(deps.err[0] ?? '', /^error: cannot write .*EACCES/);
  assert.ok(deps.err[0]?.includes(manifestOf(tmp)), deps.err[0]);
  assert.deepEqual(readdirSync(hostsDir), [], 'no temp file left behind');
  assert.ok(existsSync(wrapperOf(tmp)), 'the wrapper, written first, is in place');
});

test('runInstallChromeHost --uninstall never removes a directory: a directory at the manifest path is an error and stays', (t) => {
  const tmp = scratch(t);
  mkdirSync(join(tmp, 'hosts'), { recursive: true });
  mkdirSync(manifestOf(tmp));
  const deps = fakeDeps(tmp);
  assert.equal(runInstallChromeHost(['--hosts-dir', join(tmp, 'hosts'), '--uninstall'], deps), 1);
  assert.deepEqual(deps.out, [`absent: ${wrapperOf(tmp)}`]);
  assert.match(deps.err[0] ?? '', /^error: cannot remove /);
  assert.ok(deps.err[0]?.includes(manifestOf(tmp)));
  assert.ok(statSync(manifestOf(tmp)).isDirectory(), 'the directory survives');
});

// ---------------------------------------------------------------------------
// CLI: dist/index.js install-chrome-host under a temp HOME
// ---------------------------------------------------------------------------

test('a. install with a symlinked node on PATH: executable sh wrapper with the symlink and the host path, manifest with one origin, six report lines, exit 0', (t) => {
  const tmp = scratch(t);
  const { pathVar, nodeLink } = symlinkedNodePath(tmp);
  const run = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), pathVar);
  expectReport(run, tmp, nodeLink, OTHER_ID);
  const wrapper = expectWrapper(wrapperOf(tmp), nodeLink);
  assert.ok(wrapper.includes(`"${nodeLink}"`));
  assert.ok(wrapper.includes(`"${DIST_HOST}"`));
  assert.ok(!wrapper.includes(process.execPath) || process.execPath === nodeLink, 'the Cellar-style execPath is not baked in when the symlink matches');
  expectManifest(manifestOf(tmp), wrapperOf(tmp), OTHER_ID);
  assert.deepEqual(readdirSync(join(tmp, 'data', DATA_DIR_NAME)), [WRAPPER_FILE]);
  assert.deepEqual(readdirSync(join(tmp, 'hosts')), [MANIFEST_FILE]);
  assert.equal(statSync(join(tmp, 'data', DATA_DIR_NAME)).mode & 0o777, 0o755, 'data dir mode');
});

test('b. install with PATH=/bin only: the wrapper carries process.execPath', (t) => {
  const tmp = scratch(t);
  const run = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), NO_CLIPBOARD_PATH);
  expectReport(run, tmp, process.execPath, OTHER_ID);
  const wrapper = expectWrapper(wrapperOf(tmp), process.execPath);
  assert.ok(wrapper.includes(`"${process.execPath}"`));
});

test('c. re-running the install is idempotent: both files byte-identical, each directory holds exactly one file', (t) => {
  const tmp = scratch(t);
  const { pathVar, nodeLink } = symlinkedNodePath(tmp);
  const first = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), pathVar);
  expectReport(first, tmp, nodeLink, OTHER_ID);
  const wrapperBefore = readFileSync(wrapperOf(tmp));
  const manifestBefore = readFileSync(manifestOf(tmp));
  const second = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), pathVar);
  expectReport(second, tmp, nodeLink, OTHER_ID);
  assert.deepEqual(readFileSync(wrapperOf(tmp)), wrapperBefore, 'wrapper byte-identical');
  assert.deepEqual(readFileSync(manifestOf(tmp)), manifestBefore, 'manifest byte-identical');
  assert.equal(first.stdout, second.stdout, 'the report is the same too');
  assert.deepEqual(readdirSync(join(tmp, 'data', DATA_DIR_NAME)), [WRAPPER_FILE]);
  assert.deepEqual(readdirSync(join(tmp, 'hosts')), [MANIFEST_FILE]);
});

test('d. the written wrapper runs the host: a status frame on stdin under PATH=/bin yields one ok reply naming sidequest-mcp', (t) => {
  const tmp = scratch(t);
  const { pathVar } = symlinkedNodePath(tmp);
  const run = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), pathVar);
  assert.equal(run.status, 0, run.stderr);
  // Chrome passes the extension origin as the only argument; the wrapper's "$@" forwards it.
  const result = spawnSync(wrapperOf(tmp), [ORIGIN], {
    env: { HOME: tmp, PATH: NO_CLIPBOARD_PATH },
    input: encodeFrame({ type: 'status' }),
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, String(result.error));
  const stderr = result.stderr.toString('utf8');
  assert.equal(result.status, 0, `wrapper must exit 0; stderr: ${stderr}`);
  const frames = decodeFrames(result.stdout);
  assert.equal(frames.length, 1, 'exactly one reply frame');
  const reply = frames[0] as Record<string, unknown>;
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.name, 'sidequest-mcp');
  assert.equal(typeof reply.version, 'string');
  assert.equal(reply.stateDir, join(tmp, '.local', 'state', 'sidequest-mcp'), 'the host resolved the temp HOME, not the real one');
  assert.match(stderr, /^\[sidequest-mcp-host\] status: ok in \d+ ms\n$/);
  assert.ok(!existsSync(join(tmp, '.local', 'state')), 'status creates nothing');
});

test('e. --uninstall removes exactly the two files, leaves planted siblings and both directories, prints removed: twice; a second run prints absent: twice', (t) => {
  const tmp = scratch(t);
  const install = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID));
  assert.equal(install.status, 0, install.stderr);
  const dataDirPath = join(tmp, 'data', DATA_DIR_NAME);
  const hostsDirPath = join(tmp, 'hosts');
  writeFileSync(join(dataDirPath, 'keep.txt'), 'planted\n');
  writeFileSync(join(hostsDirPath, 'com.example.other.json'), '{}\n');

  const first = runCli(tmp, installArgs(tmp, '--uninstall'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  assert.deepEqual(lines(first.stdout), [`removed: ${wrapperOf(tmp)}`, `removed: ${manifestOf(tmp)}`]);
  assert.ok(!existsSync(wrapperOf(tmp)));
  assert.ok(!existsSync(manifestOf(tmp)));
  assert.deepEqual(readdirSync(dataDirPath), ['keep.txt']);
  assert.deepEqual(readdirSync(hostsDirPath), ['com.example.other.json']);

  const second = runCli(tmp, installArgs(tmp, '--uninstall'));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
  assert.deepEqual(lines(second.stdout), [`absent: ${wrapperOf(tmp)}`, `absent: ${manifestOf(tmp)}`]);
  assert.deepEqual(readdirSync(dataDirPath), ['keep.txt']);
  assert.deepEqual(readdirSync(hostsDirPath), ['com.example.other.json']);
});

test('e2. --uninstall on a machine that never installed exits 0 with absent: twice and creates no directory', (t) => {
  const tmp = scratch(t);
  const run = runCli(tmp, installArgs(tmp, '--uninstall'));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(run.stdout), [`absent: ${wrapperOf(tmp)}`, `absent: ${manifestOf(tmp)}`]);
  assert.deepEqual(readdirSync(tmp), []);
});

test('f. a malformed --extension-id (ABC, 31 characters) exits 2 with empty stdout, the usage on stderr and no files created', (t) => {
  const tmp = scratch(t);
  for (const bad of ['ABC', OTHER_ID.slice(0, 31)]) {
    const run = runCli(tmp, installArgs(tmp, '--extension-id', bad));
    assert.equal(run.status, 2, `${bad}: ${run.stderr}`);
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.includes(`invalid extension id "${bad}"`), run.stderr);
    assert.ok(run.stderr.includes(INSTALL_USAGE), run.stderr);
  }
  assert.deepEqual(readdirSync(tmp), [], 'nothing created');
});

test('g. an unknown install argument exits 2; dist/index.js bogus and --help exit 2 with the two-line usage on stderr, empty stdout, and end on their own', (t) => {
  const tmp = scratch(t);
  const unknown = runCli(tmp, installArgs(tmp, '--force'));
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.equal(unknown.stdout, '');
  assert.ok(unknown.stderr.includes('unknown argument "--force"'), unknown.stderr);
  for (const arg of ['bogus', '--help', 'install']) {
    const run = runCli(tmp, [arg]);
    assert.equal(run.status, 2, `${arg}: ${run.stderr}`);
    assert.equal(run.stdout, '', 'nothing on stdout: fd 1 stays the MCP wire');
    const err = lines(run.stderr);
    assert.equal(err.length, 2, run.stderr);
    assert.ok(err[0]?.startsWith('usage: sidequest-mcp'), err[0]);
    assert.ok(err[0]?.includes('stdio'), err[0]);
    assert.ok(err[1]?.includes(INSTALL_USAGE), err[1]);
  }
  assert.deepEqual(readdirSync(tmp), []);
});

test('h. without --extension-id the manifest carries the id derived from extension/manifest.json', (t) => {
  const tmp = scratch(t);
  const run = runCli(tmp, installArgs(tmp));
  expectReport(run, tmp, process.execPath, EXPECTED_EXTENSION_ID);
  const manifest = expectManifest(manifestOf(tmp), wrapperOf(tmp), EXPECTED_EXTENSION_ID);
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${EXPECTED_EXTENSION_ID}/`]);
});

test('i. a relative --hosts-dir exits 2 with nothing written', (t) => {
  const tmp = scratch(t);
  const run = runCli(tmp, ['install-chrome-host', '--hosts-dir', 'relative/dir', '--extension-id', OTHER_ID]);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(run.stdout, '');
  assert.ok(run.stderr.includes('--hosts-dir must be an absolute directory, got "relative/dir"'), run.stderr);
  assert.deepEqual(readdirSync(tmp), []);
});

test('j. platform branch without --hosts-dir: darwin writes under HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts; elsewhere exit 1 names the platform', (t) => {
  const tmp = scratch(t);
  const run = runCli(tmp, ['install-chrome-host', '--extension-id', OTHER_ID]);
  if (process.platform === 'darwin') {
    assert.equal(run.status, 0, run.stderr);
    const hostsDir = join(tmp, ...CHROME_HOSTS_DIR_DARWIN);
    assert.equal(hostsDir, join(tmp, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'));
    const manifestPath = join(hostsDir, MANIFEST_FILE);
    assert.ok(existsSync(manifestPath), `${manifestPath} must exist`);
    expectManifest(manifestPath, wrapperOf(tmp), OTHER_ID);
    assert.deepEqual(readdirSync(hostsDir), [MANIFEST_FILE]);
    const out = lines(run.stdout);
    assert.equal(out[1], `manifest: ${manifestPath}`);
    expectWrapper(wrapperOf(tmp), process.execPath);
  } else {
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.includes(`unsupported platform "${process.platform}"`), run.stderr);
    assert.ok(run.stderr.includes('--hosts-dir'), run.stderr);
    assert.deepEqual(readdirSync(tmp), [], 'nothing written, not even the wrapper');
  }
});

test('l. a dist copy under an _npx cache layout: install exits 1 with the npm install -g fix and writes nothing', (t) => {
  const tmp = scratch(t);
  const index = layoutCopy(tmp, 'cache', '_npx', '0123456789abcdef');
  const run = runCli(tmp, installArgs(tmp, '--extension-id', OTHER_ID), NO_CLIPBOARD_PATH, index);
  assert.equal(run.status, 1, `stdout: ${run.stdout}\nstderr: ${run.stderr}`);
  assert.equal(run.stdout, '', 'nothing on stdout');
  const err = lines(run.stderr);
  assert.equal(err.length, 1, run.stderr);
  assert.ok(err[0]?.startsWith('error: '), err[0]);
  assert.ok(err[0]?.includes('npm install -g sidequest-mcp'), err[0]);
  assert.ok(err[0]?.includes('/_npx/'), err[0]);
  assert.ok(!existsSync(join(tmp, 'data')), 'no data dir created');
  assert.ok(!existsSync(join(tmp, 'hosts')), 'no hosts dir created');
});

test('m. a package copy under a global-install prefix layout: install exits 0 with the derived id, the copied host path and the packaged extension directory to load; --uninstall removes both files', (t) => {
  const tmp = scratch(t);
  const index = layoutCopy(tmp, 'prefix', 'lib');
  const run = runCli(tmp, installArgs(tmp), NO_CLIPBOARD_PATH, index);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '', 'a clean install from a global prefix prints nothing on stderr');
  const out = lines(run.stdout);
  assert.deepEqual(
    out.map((line) => line.slice(0, line.indexOf(':'))),
    [...LABELS],
    run.stdout,
  );
  assert.equal(out[0], `wrapper: ${wrapperOf(tmp)}`);
  assert.equal(out[1], `manifest: ${manifestOf(tmp)}`);
  assert.equal(out[2], `node: ${process.execPath}`);
  // Node realpaths the module URL the host path is derived from, and macOS
  // realpaths /tmp to /private/tmp, so both sides are compared as realpaths.
  const hostPath = realpathSync(join(dirname(index), 'host', 'index.js'));
  assert.equal(out[3], `host: ${hostPath}`);
  assert.ok(hostPath.startsWith(realpathSync(join(tmp, 'prefix'))), `${hostPath} must live under the copied prefix`);
  assert.notEqual(hostPath, DIST_HOST, 'the copied host, not the repo build');
  assert.equal(out[4], 'extension id: ohehjffajkjjoiafecjhebejcdbpjiji');
  assert.equal(out[4], `extension id: ${EXPECTED_EXTENSION_ID}`);
  assert.ok(out[5]?.includes('chrome://extensions'), out[5]);
  const extensionDir = realpathSync(join(dirname(index), '..', 'extension'));
  assert.ok(out[5]?.includes(`choose ${extensionDir};`), out[5]);
  for (const file of ['manifest.json', 'popup.html', 'popup.css', 'dist/worker.js', 'dist/popup.js']) {
    assert.ok(existsSync(join(extensionDir, file)), `${file} must be in the directory Chrome loads`);
  }
  expectManifest(manifestOf(tmp), wrapperOf(tmp), EXPECTED_EXTENSION_ID);
  const wrapper = readFileSync(wrapperOf(tmp), 'utf8');
  assert.equal(wrapper.split('\n')[2], `exec "${process.execPath}" "${hostPath}" "$@"`, wrapper);

  const removed = runCli(tmp, installArgs(tmp, '--uninstall'), NO_CLIPBOARD_PATH, index);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(removed.stderr, '');
  assert.deepEqual(lines(removed.stdout), [`removed: ${wrapperOf(tmp)}`, `removed: ${manifestOf(tmp)}`]);
  assert.ok(!existsSync(wrapperOf(tmp)) && !existsSync(manifestOf(tmp)), 'both files gone');
});

test('k. the real HOME, ~/.local/share and ~/Library were never the target of any case in this file', () => {
  // Every CLI case went through runCli (which refuses the real HOME) or
  // injected deps with a temp HOME; this pins the assumption those rely on.
  assert.ok(typeof process.env.HOME === 'string' && process.env.HOME.length > 0, 'the suite needs a real HOME to compare against');
  assert.ok(!tmpdir().startsWith(process.env.HOME), 'the OS temp dir must not live under HOME, or the refusal in runCli would be meaningless');
});
