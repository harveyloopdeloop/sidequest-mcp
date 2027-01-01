import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../src/install/chrome-host.ts';
import { EXTENSION_ID_PATTERN, extensionIdFromKey } from '../src/install/extension-id.ts';

/**
 * Manifest and source guard for the Chrome extension (D030, D033 suite 4,
 * R026). Chrome itself never runs in `npm test`; what can be proven offline
 * is that the committed manifest stays inside the compliance envelope
 * (Manifest V3, exactly the five permissions, no content scripts, no host
 * permissions, no CSP relaxation, the fixed key that yields the documented
 * id), that popup.html loads exactly one relative module script and nothing
 * inline, that nothing under extension/src or the built extension/dist
 * reaches the network, a page, a tab list or a provider hostname, that the
 * host name the client sends equals the one the installer writes, that the
 * build wiring (extension/tsconfig.json, package.json scripts, @types/chrome)
 * is in place, and that the built modules import only each other. Everything
 * reads git-tracked files or the `npm run build` output `npm test` produces.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXTENSION = join(ROOT, 'extension');
const EXTENSION_SRC = join(EXTENSION, 'src');
const EXTENSION_DIST = join(EXTENSION, 'dist');

/** The id Chrome derives from the committed `key`; README and the install suite pin the same string. */
const EXPECTED_EXTENSION_ID = 'ohehjffajkjjoiafecjhebejcdbpjiji';
/** The only permissions the extension may ask for, in manifest order (R026, D013). */
const PERMISSIONS = ['nativeMessaging', 'clipboardRead', 'clipboardWrite', 'storage', 'alarms'] as const;
/** Manifest keys that would widen the envelope; none may be present at all. */
const FORBIDDEN_MANIFEST_KEYS = [
  'content_scripts',
  'host_permissions',
  'optional_permissions',
  'optional_host_permissions',
  'content_security_policy',
  'web_accessible_resources',
  'externally_connectable',
  'devtools_page',
  'side_panel',
] as const;
/** The three compiled modules the manifest and popup.html point at (through imports). */
const BUILT_MODULES = ['popup.js', 'worker.js', 'host-client.js'] as const;
const SOURCE_MODULES = ['popup.ts', 'worker.ts', 'host-client.ts'] as const;
/**
 * Text that must never appear under extension/src or extension/dist: network
 * access, dynamic code, page access, tab enumeration, markup from strings,
 * provider hostnames and the replace flag the popup never offers (D030).
 * Comments count too (tsc keeps them in the build output).
 */
const SOURCE_NEEDLES = [
  'fetch(',
  'XMLHttpRequest',
  'WebSocket',
  'eval(',
  'importScripts',
  'chrome.scripting',
  'executeScript',
  'chrome.tabs.query',
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'document.write',
  'connectNative',
  'chatgpt.com',
  'gemini.google.com',
  'claude.ai',
  ['replace', 'true'].join(': '),
] as const;

function readText(...parts: string[]): string {
  return readFileSync(join(ROOT, ...parts), 'utf8');
}

function readJson(...parts: string[]): Record<string, unknown> {
  return JSON.parse(readText(...parts)) as Record<string, unknown>;
}

/** Every regular file under `dir`, recursively, as absolute paths; an absent dir is an empty list. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8', withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const manifest = readJson('extension', 'manifest.json');

// ---------------------------------------------------------------------------
// extension/manifest.json
// ---------------------------------------------------------------------------

test('extension/manifest.json is Manifest V3 with a name, a version and a description that names no person', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'sidequest-mcp handoff');
  assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(!String(manifest.description).includes('@'), 'the description carries no email');
});

test('extension/manifest.json permissions are exactly nativeMessaging, clipboardRead, clipboardWrite, storage, alarms in that order', () => {
  assert.deepEqual(manifest.permissions, [...PERMISSIONS]);
});

for (const key of FORBIDDEN_MANIFEST_KEYS) {
  test(`extension/manifest.json has no ${key}`, () => {
    assert.equal(key in manifest, false, `${key} must be absent from the manifest`);
  });
}

test('extension/manifest.json key is the base64 of a DER SubjectPublicKeyInfo and derives the documented extension id', () => {
  const key = manifest.key;
  assert.equal(typeof key, 'string');
  const der = Buffer.from(String(key), 'base64');
  assert.ok(der.length > 0, 'the key must decode to bytes');
  assert.equal(der[0], 0x30, 'a DER SubjectPublicKeyInfo starts with the SEQUENCE tag 0x30');
  assert.match(EXPECTED_EXTENSION_ID, EXTENSION_ID_PATTERN);
  assert.equal(extensionIdFromKey(String(key)), EXPECTED_EXTENSION_ID);
});

test('extension/manifest.json action opens popup.html and the background is the module service worker dist/worker.js', () => {
  const action = manifest.action as Record<string, unknown>;
  assert.equal(action.default_popup, 'popup.html');
  assert.equal(typeof action.default_title, 'string');
  const background = manifest.background as Record<string, unknown>;
  assert.equal(background.service_worker, 'dist/worker.js');
  assert.equal(background.type, 'module');
  assert.equal('scripts' in background, false, 'an MV3 background has no scripts array');
  assert.equal('page' in background, false, 'an MV3 background has no page');
});

test('extension/ holds exactly manifest.json, popup.html, popup.css, tsconfig.json and the src/ modules (plus the git-ignored dist/)', () => {
  const entries = readdirSync(EXTENSION, { encoding: 'utf8' })
    .filter((entry) => !entry.startsWith('.'))
    .sort();
  assert.deepEqual(
    entries.filter((entry) => entry !== 'dist'),
    ['manifest.json', 'popup.css', 'popup.html', 'src', 'tsconfig.json'],
  );
  const sources = readdirSync(EXTENSION_SRC, { encoding: 'utf8' }).sort();
  assert.deepEqual(sources, [...SOURCE_MODULES].sort());
});

// ---------------------------------------------------------------------------
// popup.html
// ---------------------------------------------------------------------------

test('extension/popup.html has exactly one script tag: type module, relative src under dist/, empty body, and no inline handlers', () => {
  const html = readText('extension', 'popup.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'exactly one <script> element');
  const [, attributes, body] = scripts[0] as RegExpMatchArray;
  assert.equal((body ?? '').trim(), '', 'the script element must have no inline body');
  assert.match(attributes ?? '', /\btype=["']module["']/, 'the script must be an ES module');
  const src = /\bsrc=["']([^"']+)["']/.exec(attributes ?? '')?.[1];
  assert.equal(src, 'dist/popup.js', 'the script src must be the relative dist/popup.js');
  assert.ok(!/<script\b[^>]*>\s*\S/.test(html.replace(scripts[0]?.[0] ?? '', '')), 'no second script element');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no on*= attributes (inline handlers)');
  assert.doesNotMatch(html, /javascript:/i, 'no javascript: URLs');
  assert.doesNotMatch(html, /https?:\/\//i, 'popup.html references nothing remote');
  const links = [...html.matchAll(/<link\b([^>]*)>/gi)].map((match) => match[1] ?? '');
  assert.equal(links.length, 1, 'exactly one <link>: the stylesheet');
  assert.match(links[0] ?? '', /\bhref=["']popup\.css["']/, 'the stylesheet is the relative popup.css');
  for (const id of ['refresh', 'notice', 'jobs', 'footer']) {
    assert.ok(html.includes(`id="${id}"`), `popup.html must have the #${id} element popup.ts renders into`);
  }
});

// ---------------------------------------------------------------------------
// Source and build needles
// ---------------------------------------------------------------------------

test('the needle scan walks extension/src and the built extension/dist (not vacuously empty)', () => {
  const files = [...filesUnder(EXTENSION_SRC), ...filesUnder(EXTENSION_DIST)].map((file) => relative(ROOT, file));
  for (const expected of [
    ...SOURCE_MODULES.map((name) => join('extension', 'src', name)),
    ...BUILT_MODULES.map((name) => join('extension', 'dist', name)),
  ]) {
    assert.ok(files.includes(expected), `${expected} must exist (npm test builds first); found: ${files.join(', ')}`);
  }
});

for (const needle of SOURCE_NEEDLES) {
  test(`nothing under extension/src or extension/dist contains ${JSON.stringify(needle)}`, () => {
    const hits: string[] = [];
    for (const file of [...filesUnder(EXTENSION_SRC), ...filesUnder(EXTENSION_DIST)]) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          if (line.includes(needle)) hits.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, [], `forbidden ${JSON.stringify(needle)} in the extension:\n${hits.join('\n')}`);
  });
}

test('the needle list is the full plan list plus the markup and connectNative pins, and the replace needle is spelled as the host expects', () => {
  for (const planned of [
    'fetch(',
    'XMLHttpRequest',
    'WebSocket',
    'eval(',
    'importScripts',
    'chrome.scripting',
    'executeScript',
    'chrome.tabs.query',
    'innerHTML',
    'chatgpt.com',
    'gemini.google.com',
    'claude.ai',
  ]) {
    assert.ok((SOURCE_NEEDLES as readonly string[]).includes(planned), `${planned} must be a needle`);
  }
  assert.ok((SOURCE_NEEDLES as readonly string[]).includes('replace: true'), 'the replace needle must be the JSON-ish spelling the popup would have to write');
});

test('only extension/src/host-client.ts calls chrome.runtime.sendNativeMessage, and it names HOST_NAME from src/install/chrome-host.ts', () => {
  const client = readText('extension', 'src', 'host-client.ts');
  const literal = /export const HOST_NAME = '([^']+)';/.exec(client)?.[1];
  assert.equal(literal, HOST_NAME, 'the host name the extension sends must equal the one the installer writes');
  assert.match(client, /chrome\.runtime\.sendNativeMessage\(HOST_NAME,/, 'the client sends to HOST_NAME, never a second literal');
  for (const name of ['popup.ts', 'worker.ts']) {
    assert.ok(!readText('extension', 'src', name).includes('sendNativeMessage'), `${name} must go through callHost, not the API directly`);
  }
});

test('extension/src never touches the network, a page or a tab list through the chrome namespace beyond runtime, storage, alarms, action and tabs.create', () => {
  const allowed = new Set(['chrome.runtime.', 'chrome.storage.', 'chrome.alarms.', 'chrome.action.', 'chrome.tabs.create(']);
  for (const file of filesUnder(EXTENSION_SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/chrome\.[a-zA-Z]+\.[a-zA-Z]+\(?/g)) {
      const use = match[0];
      const ok = [...allowed].some((prefix) => use.startsWith(prefix));
      assert.ok(ok, `${relative(ROOT, file)} uses ${use}, outside the allowed chrome.* surface`);
    }
  }
});

test('extension/src/worker.ts creates one periodic alarm with periodInMinutes: 1 and sets the badge', () => {
  const worker = readText('extension', 'src', 'worker.ts');
  assert.match(worker, /chrome\.alarms\.create\(/, 'the worker creates the alarm');
  assert.match(worker, /ALARM_PERIOD_MINUTES = 1;/, 'the period is one minute (D034)');
  assert.match(worker, /periodInMinutes: ALARM_PERIOD_MINUTES/, 'the alarm uses the pinned period');
  assert.match(worker, /chrome\.action\.setBadgeText\(/, 'the worker sets the badge');
  assert.match(worker, /chrome\.runtime\.onMessage\.addListener\(/, 'the worker answers the popup');
  assert.match(worker, /BADGE_FAILED = '!';/, 'a failed list shows !');
});

// ---------------------------------------------------------------------------
// Build output
// ---------------------------------------------------------------------------

test('extension/dist/popup.js, worker.js and host-client.js exist after the build and import only relative ./*.js specifiers', () => {
  for (const name of BUILT_MODULES) {
    const path = join(EXTENSION_DIST, name);
    assert.ok(existsSync(path), `${relative(ROOT, path)} must be built by npm run build`);
    const text = readFileSync(path, 'utf8');
    const specifiers = [
      ...[...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((match) => match[1] ?? ''),
      ...[...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1] ?? ''),
      ...[...text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)].map((match) => match[1] ?? ''),
    ];
    for (const specifier of specifiers) {
      assert.match(specifier, /^\.\/[A-Za-z0-9_-]+\.js$/, `${name} imports ${specifier}; only ./<module>.js is allowed`);
      assert.ok(
        (BUILT_MODULES as readonly string[]).includes(specifier.slice(2)),
        `${name} imports ${specifier}, which is not one of the built modules`,
      );
    }
    assert.ok(!text.includes('.ts"') && !text.includes(".ts'"), `${name} must not import a .ts specifier (rewriteRelativeImportExtensions)`);
  }
  assert.ok(
    readFileSync(join(EXTENSION_DIST, 'popup.js'), 'utf8').includes('./host-client.js'),
    'popup.js imports the host client',
  );
  assert.ok(
    readFileSync(join(EXTENSION_DIST, 'worker.js'), 'utf8').includes('./host-client.js'),
    'worker.js imports the host client',
  );
  const built = readdirSync(EXTENSION_DIST, { encoding: 'utf8' }).filter((entry) => entry.endsWith('.js')).sort();
  assert.deepEqual(built, [...BUILT_MODULES].sort(), 'the build emits exactly the three modules');
});

// ---------------------------------------------------------------------------
// Build wiring: extension/tsconfig.json, package.json, .gitignore
// ---------------------------------------------------------------------------

test('extension/tsconfig.json compiles src into dist with lib dom and types chrome', () => {
  const tsconfig = readJson('extension', 'tsconfig.json');
  const options = tsconfig.compilerOptions as Record<string, unknown>;
  const lib = (options.lib as string[]).map((entry) => entry.toLowerCase());
  assert.ok(lib.includes('dom'), `lib must include dom; got ${lib.join(', ')}`);
  assert.deepEqual(options.types, ['chrome']);
  assert.equal(options.outDir, 'dist');
  assert.equal(options.rootDir, 'src');
  assert.deepEqual(tsconfig.include, ['src']);
  assert.equal(options.strict, true);
  assert.equal(options.rewriteRelativeImportExtensions, true, 'source imports end in .ts and are rewritten to .js');
  assert.equal('extends' in tsconfig, false, 'the extension config is standalone (the server config has types: node and rootDir src)');
});

test('.gitignore contains the line dist/ (so extension/dist is never committed and npm run build precedes load unpacked)', () => {
  const lines = readText('.gitignore')
    .split('\n')
    .map((line) => line.trim());
  assert.ok(lines.includes('dist/'), '.gitignore must contain the line "dist/"');
});

test('package.json build and typecheck both name extension/tsconfig.json, and @types/chrome is a devDependency only', () => {
  const pkg = readJson('package.json');
  const scripts = pkg.scripts as Record<string, string>;
  assert.equal(scripts.build, 'tsc -p tsconfig.json && tsc -p extension/tsconfig.json');
  assert.equal(scripts.typecheck, 'tsc --noEmit -p tsconfig.typecheck.json && tsc --noEmit -p extension/tsconfig.json');
  const dev = pkg.devDependencies as Record<string, string>;
  const runtime = pkg.dependencies as Record<string, string>;
  assert.equal(typeof dev['@types/chrome'], 'string', '@types/chrome must be a devDependency');
  assert.equal('@types/chrome' in runtime, false, '@types/chrome must not be a runtime dependency');
  const lock = readJson('package-lock.json');
  const packages = lock.packages as Record<string, Record<string, unknown>>;
  assert.equal(typeof packages['node_modules/@types/chrome']?.version, 'string', 'package-lock.json must resolve @types/chrome');
  assert.equal(packages['node_modules/@types/chrome']?.dev, true, 'the lock marks @types/chrome as dev');
});

test('tsconfig.json and tsconfig.typecheck.json do not include the extension tree (it has its own lib and types)', () => {
  assert.deepEqual(readJson('tsconfig.json').include, ['src']);
  assert.deepEqual(readJson('tsconfig.typecheck.json').include, ['src', 'test', 'scripts']);
});
