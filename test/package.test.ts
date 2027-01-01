import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Package contract: what an installed copy and a contributor's checkout rely
 * on. The package.json fields, the built bin targets, the committed test
 * shims, the example entry, the version shared by package.json, the extension
 * manifest and the changelog, the config key table the docs copy from
 * src/config.ts, and the npm pack file list. The pins read git-tracked files
 * relative to the repo root; the pack check runs `npm pack --dry-run --json`
 * there and needs dist/ built, which `npm test` does first.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function readText(...parts: string[]): string {
  return readFileSync(join(ROOT, ...parts), 'utf8');
}

function readJson(...parts: string[]): Record<string, unknown> {
  return JSON.parse(readText(...parts)) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// package.json / package-lock.json
// ---------------------------------------------------------------------------

test('package.json: name, module type, MIT licence', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, 'sidequest-mcp');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
});

test('package.json runtime contract: engines, both bins, files, exports map', () => {
  const pkg = readJson('package.json');
  const engines = pkg.engines as Record<string, unknown>;
  const bin = pkg.bin as Record<string, unknown>;
  assert.equal(engines.node, '>=22.18');
  assert.equal(bin['sidequest-mcp'], 'dist/index.js');
  assert.equal(bin['sidequest-mcp-host'], 'dist/host/index.js');
  assert.deepEqual(Object.keys(bin).sort(), ['sidequest-mcp', 'sidequest-mcp-host']);
  assert.deepEqual(pkg.files, ['dist', 'extension/manifest.json', 'extension/popup.html', 'extension/popup.css', 'extension/dist']);
  // No "." entry on purpose: dist/index.js is started by path, the store is
  // the one module another package may import, and package.json stays
  // readable for version checks. Everything else in dist/ is sealed.
  assert.deepEqual(pkg.exports, { './jobs/store': './dist/jobs/store.js', './package.json': './package.json' });
});

test('the built dist/host/index.js and the exports target dist/jobs/store.js exist after npm run build; the host starts with the node shebang', () => {
  const host = join(ROOT, 'dist', 'host', 'index.js');
  assert.ok(existsSync(host), 'dist/host/index.js must be built (npm test runs npm run build first)');
  assert.equal(readFileSync(host, 'utf8').split('\n')[0], '#!/usr/bin/env node');
  assert.ok(existsSync(join(ROOT, 'dist', 'jobs', 'store.js')), 'the exports target ./dist/jobs/store.js must be built');
});

test('package.json runtime dependencies are exactly the SDK server package and zod', () => {
  const pkg = readJson('package.json');
  const deps = pkg.dependencies as Record<string, unknown>;
  assert.deepEqual(Object.keys(deps).sort(), ['@modelcontextprotocol/server', 'zod']);
});

test('package.json extension wiring: @types/chrome is a devDependency only; build and typecheck both run extension/tsconfig.json', () => {
  const pkg = readJson('package.json');
  const deps = pkg.dependencies as Record<string, unknown>;
  const devDeps = pkg.devDependencies as Record<string, unknown>;
  const scripts = pkg.scripts as Record<string, unknown>;
  assert.equal(typeof devDeps['@types/chrome'], 'string', '@types/chrome must be a devDependency');
  assert.equal('@types/chrome' in deps, false, '@types/chrome must not be a runtime dependency');
  assert.ok(String(scripts.build).includes('extension/tsconfig.json'), 'scripts.build must also build extension/tsconfig.json');
  assert.ok(String(scripts.typecheck).includes('extension/tsconfig.json'), 'scripts.typecheck must also check extension/tsconfig.json');
  assert.ok(existsSync(join(ROOT, 'extension', 'tsconfig.json')), 'extension/tsconfig.json must exist');
});

test('package.json scripts: build, typecheck, test (with a timeout), start', () => {
  const pkg = readJson('package.json');
  const scripts = pkg.scripts as Record<string, unknown>;
  for (const name of ['build', 'typecheck', 'test', 'start']) {
    assert.equal(typeof scripts[name], 'string', `scripts.${name} must exist`);
  }
  assert.ok(
    String(scripts.test).includes('--test-timeout'),
    'scripts.test must set --test-timeout so an unclosed client cannot hang the suite forever',
  );
});

test('package.json scripts.smoke:live is the manual live smoke script, outside npm test', () => {
  const pkg = readJson('package.json');
  const scripts = pkg.scripts as Record<string, unknown>;
  assert.equal(scripts['smoke:live'], 'node scripts/smoke-live.ts');
  assert.ok(existsSync(join(ROOT, 'scripts', 'smoke-live.ts')), 'scripts/smoke-live.ts must exist');
  assert.ok(
    String(scripts.test).includes('"test/**/*.test.ts"'),
    'scripts.test must still run exactly the test/**/*.test.ts glob',
  );
  assert.ok(!String(scripts.test).includes('scripts'), 'scripts.test must not run anything under scripts/');
});

test('package.json release metadata: no private field, publishConfig.access public, repository/bugs/homepage at the GitHub repository', () => {
  const pkg = readJson('package.json');
  assert.equal('private' in pkg, false, 'package.json must not be private: the package is published to npm');
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/harveyloopdeloop/sidequest-mcp.git' });
  assert.deepEqual(pkg.bugs, { url: 'https://github.com/harveyloopdeloop/sidequest-mcp/issues' });
  assert.equal(pkg.homepage, 'https://github.com/harveyloopdeloop/sidequest-mcp#readme');
});

test('tsconfig.typecheck.json type-checks src, test and scripts; tsconfig.json builds only src', () => {
  assert.deepEqual(readJson('tsconfig.typecheck.json').include, ['src', 'test', 'scripts']);
  assert.deepEqual(readJson('tsconfig.json').include, ['src']);
});

test('package-lock.json exists, names the same package and its root entry carries the same bin map', () => {
  assert.ok(existsSync(join(ROOT, 'package-lock.json')), 'package-lock.json must be committed for npm ci');
  const lock = readJson('package-lock.json');
  assert.equal(lock.name, 'sidequest-mcp');
  const root = (lock.packages as Record<string, Record<string, unknown>>)[''];
  assert.deepEqual(root?.bin, readJson('package.json').bin, 'package-lock.json root bin drifted from package.json');
});

// ---------------------------------------------------------------------------
// Test shims
// ---------------------------------------------------------------------------

for (const shim of ['codex', 'agy', 'pbcopy'] as const) {
  test(`test/shims/${shim} is executable and starts with #!/bin/sh`, () => {
    const path = join(ROOT, 'test', 'shims', shim);
    assert.doesNotThrow(() => accessSync(path, constants.X_OK), `${relative(ROOT, path)} must be executable`);
    const firstLine = readFileSync(path, 'utf8').split('\n')[0];
    assert.equal(firstLine, '#!/bin/sh', `${relative(ROOT, path)} must be POSIX sh (dash on CI)`);
  });
}

// ---------------------------------------------------------------------------
// examples/: the config example and the Claude Code entry parse, and the
// entry is the bare stdio shape with no env block.
// ---------------------------------------------------------------------------

test('examples/ ships config.example.json, claude-code.mcp.json and README.md, and the JSON files parse', () => {
  for (const name of ['config.example.json', 'claude-code.mcp.json', 'README.md']) {
    assert.ok(existsSync(join(ROOT, 'examples', name)), `examples/${name} must exist`);
  }
  assert.equal(typeof readJson('examples', 'config.example.json'), 'object');
  assert.equal(typeof readJson('examples', 'claude-code.mcp.json'), 'object');
});

test('examples/claude-code.mcp.json is exactly mcpServers.sidequest-mcp: stdio, the global sidequest-mcp command, no args, no env', () => {
  const root = readJson('examples', 'claude-code.mcp.json');
  assert.deepEqual(Object.keys(root), ['mcpServers']);
  const servers = root.mcpServers as Record<string, unknown>;
  assert.deepEqual(Object.keys(servers), ['sidequest-mcp']);
  const entry = servers['sidequest-mcp'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(entry).sort(), ['args', 'command', 'type']);
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, 'sidequest-mcp', 'the bin of the global install: no path to replace');
  assert.deepEqual(entry.args, []);
  assert.equal('env' in entry, false, 'no env block: configuration goes through the config file');
});

// ---------------------------------------------------------------------------
// Version: one number in package.json, the extension manifest and the
// changelog heading.
// ---------------------------------------------------------------------------

test('extension/manifest.json version equals package.json version', () => {
  const version = readJson('package.json').version;
  assert.equal(typeof version, 'string');
  assert.equal(readJson('extension', 'manifest.json').version, version, 'the extension version must track package.json');
});

test('CHANGELOG.md has an Unreleased section and a dated heading for the package version', () => {
  const text = readText('CHANGELOG.md');
  const version = String(readJson('package.json').version);
  assert.ok(text.includes('## [Unreleased]'), 'CHANGELOG.md must keep an Unreleased section');
  const heading = `## [${version}] - `;
  assert.ok(text.includes(heading), `CHANGELOG.md must carry ${JSON.stringify(heading)} for the package version`);
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(text, new RegExp(`^${escaped}\\d{4}-\\d{2}-\\d{2}$`, 'm'), 'the release heading must end in a YYYY-MM-DD date');
});

// ---------------------------------------------------------------------------
// Key-table drift: the 12-key config table lives in the module comment of
// src/config.ts and is copied byte-for-byte into README.md and
// examples/README.md. Header, separator, 12 rows: 14 lines each.
// ---------------------------------------------------------------------------

const KEY_TABLE_HEADER = '| File key |';
const KEY_TABLE_LAST_KEY = '`providers.<id>.defaultEffort`';
const KEY_TABLE_LINES = 14;

/** The lines from the `| File key |` header through the `defaultEffort` row of a Markdown file. */
function markdownKeyTable(text: string, label: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(KEY_TABLE_HEADER));
  assert.notEqual(start, -1, `${label} must contain the ${KEY_TABLE_HEADER} header`);
  const end = lines.findIndex((line, index) => index > start && line.includes(KEY_TABLE_LAST_KEY));
  assert.notEqual(end, -1, `${label} must contain the ${KEY_TABLE_LAST_KEY} row after the header`);
  return lines.slice(start, end + 1);
}

test('the 12-key config table is byte-identical in src/config.ts, README.md and examples/README.md (14 lines each)', () => {
  const canonical = readText('src', 'config.ts')
    .split('\n')
    .filter((line) => line.startsWith(' * | '))
    .map((line) => line.slice(' * '.length));
  assert.equal(canonical.length, KEY_TABLE_LINES, 'src/config.ts must carry exactly header, separator and 12 rows');
  assert.ok(canonical[0]?.startsWith(KEY_TABLE_HEADER), 'the first table line of src/config.ts must be the header');
  assert.ok(canonical[KEY_TABLE_LINES - 1]?.includes(KEY_TABLE_LAST_KEY), 'the last table line must be defaultEffort');
  const readme = markdownKeyTable(readText('README.md'), 'README.md');
  const examples = markdownKeyTable(readText('examples', 'README.md'), 'examples/README.md');
  assert.equal(readme.length, KEY_TABLE_LINES, 'README.md key table must be 14 lines');
  assert.equal(examples.length, KEY_TABLE_LINES, 'examples/README.md key table must be 14 lines');
  assert.deepEqual(readme, canonical, 'README.md key table drifted from src/config.ts');
  assert.deepEqual(examples, canonical, 'examples/README.md key table drifted from src/config.ts');
});

// ---------------------------------------------------------------------------
// npm pack file list: the tarball carries package.json, README.md, LICENSE,
// the built dist/**/*.js and the extension as Chrome loads it (manifest,
// popup page, built modules), nothing else. Needs dist/ and extension/dist/
// built, which `npm test` does first.
// ---------------------------------------------------------------------------

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

interface PackFile {
  path: string;
}

interface PackReport {
  name: string;
  files: PackFile[];
}

/** Top-level entries that must never be packed, by path prefix. */
const NEVER_PACKED_PREFIXES = ['src/', 'test/', 'scripts/', 'examples/', 'extension/src/', '.github'] as const;
/** The loadable extension, file by file: everything manifest.json and popup.html refer to. */
const PACKED_EXTENSION = [
  'extension/dist/host-client.js',
  'extension/dist/popup.js',
  'extension/dist/worker.js',
  'extension/manifest.json',
  'extension/popup.css',
  'extension/popup.html',
] as const;
/** Extensions that must never be packed: sources, source maps, declaration files. */
const NEVER_PACKED_SUFFIXES = ['.ts', '.map', '.d.ts'] as const;

test('npm pack --dry-run lists only package.json, README.md, LICENSE, dist/**/*.js and the loadable extension, with both bin targets and dist/jobs/store.js present', () => {
  const result = spawnSync(NPM, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `npm pack --dry-run failed: ${result.stderr}`);
  const reports = JSON.parse(result.stdout) as PackReport[];
  assert.equal(reports.length, 1, 'npm pack --json must report exactly one tarball');
  assert.equal(reports[0]?.name, 'sidequest-mcp');
  const paths = (reports[0]?.files ?? []).map((file) => file.path).sort();
  assert.ok(paths.length > 0, 'the pack list must not be empty');
  for (const built of ['dist/index.js', 'dist/host/index.js', 'dist/jobs/store.js']) {
    assert.ok(paths.includes(built), `${built} must be packed; got: ${paths.join(', ')}`);
  }
  for (const name of ['package.json', 'README.md', 'LICENSE']) {
    assert.ok(paths.includes(name), `${name} must be packed; got: ${paths.join(', ')}`);
  }
  assert.deepEqual(
    paths.filter((path) => path.startsWith('extension/')),
    [...PACKED_EXTENSION],
    'exactly the loadable extension is packed',
  );
  const unexpected = paths.filter(
    (path) => !path.startsWith('extension/') && !(path === 'package.json' || path === 'README.md' || path === 'LICENSE' || /^dist\/.*\.js$/.test(path)),
  );
  assert.deepEqual(unexpected, [], `unexpected files in the tarball: ${unexpected.join(', ')}`);
  for (const path of paths) {
    for (const prefix of NEVER_PACKED_PREFIXES) {
      assert.ok(!path.startsWith(prefix), `${path} must not be packed (${prefix})`);
    }
    for (const suffix of NEVER_PACKED_SUFFIXES) {
      assert.ok(!path.endsWith(suffix), `${path} must not be packed (${suffix})`);
    }
  }
});
