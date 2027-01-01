import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import {
  clearHealthCache,
  cliHealth,
  healthLine,
  resolveBin,
  runStatus,
  type StatusOutcome,
} from '../src/providers/cli-health.ts';
import { CODEX_SPEC } from '../src/providers/codex-cli.ts';
import { AGY_SPEC } from '../src/providers/gemini-cli.ts';
import type { ProviderContext } from '../src/providers/types.ts';
import { CLEAN_PATH, SHIMS_DIR } from './helpers/client.ts';

/** Scratch dir: an empty bin dir (so PATH has no CLIs) plus a HOME for the shims. */
const tmp = mkdtempSync(join(tmpdir(), 'sidequest-health-'));
const emptyDir = join(tmp, 'empty-bin');
mkdirSync(emptyDir);
after(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => clearHealthCache());

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: `${emptyDir}:${CLEAN_PATH}`, HOME: tmp, ...extra };
}

function shimEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: `${SHIMS_DIR}:${CLEAN_PATH}`, HOME: tmp, ...extra };
}

function ctx(env: NodeJS.ProcessEnv = cleanEnv(), overrides: Partial<Config> = {}): ProviderContext {
  return { config: { ...DEFAULT_CONFIG, binDirs: [], healthTimeoutMs: 300, ...overrides }, env };
}

const CODEX_NOT_FOUND =
  'codex not found on PATH; install with `brew install --cask codex`, then run `codex login`';
const AGY_NOT_FOUND =
  'agy not found on PATH; install with `brew install --cask antigravity-cli`, then run `agy login`';

test('not-found lines are exact for both CLIs and carry no resolvedPath', async () => {
  const codex = await cliHealth(CODEX_SPEC, ctx());
  assert.deepEqual(codex, { ok: false, line: CODEX_NOT_FOUND });
  const agy = await cliHealth(AGY_SPEC, ctx());
  assert.deepEqual(agy, { ok: false, line: AGY_NOT_FOUND });
});

test('a shim on PATH resolves inside SHIMS_DIR and reports ready', async () => {
  const codex = await cliHealth(CODEX_SPEC, ctx(shimEnv()));
  assert.deepEqual(codex, { ok: true, line: 'ready', resolvedPath: join(SHIMS_DIR, 'codex') });
  const agy = await cliHealth(AGY_SPEC, ctx(shimEnv()));
  assert.deepEqual(agy, { ok: true, line: 'ready', resolvedPath: join(SHIMS_DIR, 'agy') });
});

test('binPaths.codex pointing at an executable file wins over an empty PATH', async () => {
  const path = join(SHIMS_DIR, 'codex');
  const health = await cliHealth(CODEX_SPEC, ctx(cleanEnv(), { binPaths: { codex: path } }));
  assert.deepEqual(health, { ok: true, line: 'ready', resolvedPath: path });
});

test('binPaths.codex pointing at a missing file is reported, not fallen through', async () => {
  const missing = join(tmp, 'missing');
  const health = await cliHealth(
    CODEX_SPEC,
    ctx(shimEnv(), { binPaths: { codex: missing }, binDirs: [SHIMS_DIR] }),
  );
  assert.deepEqual(health, {
    ok: false,
    line: `configured codex path ${missing} is not an executable file (SIDEQUEST_CODEX_BIN); fix the path or unset it`,
  });
});

test('binPaths.codex pointing at a directory is not an executable file either', async () => {
  const health = await cliHealth(CODEX_SPEC, ctx(cleanEnv(), { binPaths: { codex: emptyDir } }));
  assert.equal(
    health.line,
    `configured codex path ${emptyDir} is not an executable file (SIDEQUEST_CODEX_BIN); fix the path or unset it`,
  );
  assert.equal(health.ok, false);
  assert.equal('resolvedPath' in health, false);
});

test('binPaths.agy uses the SIDEQUEST_AGY_BIN name', () => {
  const missing = join(tmp, 'missing-agy');
  const resolution = resolveBin(AGY_SPEC, ctx(cleanEnv(), { binPaths: { agy: missing } }));
  assert.deepEqual(resolution, { error: 'configured-not-executable', path: missing });
  assert.equal(
    healthLine(AGY_SPEC, resolution),
    `configured agy path ${missing} is not an executable file (SIDEQUEST_AGY_BIN); fix the path or unset it`,
  );
});

test('binDirs are searched after PATH', async () => {
  const health = await cliHealth(CODEX_SPEC, ctx(cleanEnv(), { binDirs: [SHIMS_DIR] }));
  assert.deepEqual(health, { ok: true, line: 'ready', resolvedPath: join(SHIMS_DIR, 'codex') });
});

test('PATH entries come before binDirs and empty PATH entries are skipped', () => {
  const env: NodeJS.ProcessEnv = { PATH: `:${emptyDir}::${SHIMS_DIR}:` };
  const viaPath = resolveBin(CODEX_SPEC, ctx(env, { binDirs: [emptyDir] }));
  assert.deepEqual(viaPath, { path: join(SHIMS_DIR, 'codex') });
  const noPath = resolveBin(CODEX_SPEC, ctx({}, { binDirs: [] }));
  assert.deepEqual(noPath, { error: 'not-found' });
});

test('SHIM_MODE=not-logged-in gives the exact login line and keeps resolvedPath', async () => {
  const codex = await cliHealth(CODEX_SPEC, ctx(shimEnv({ SHIM_MODE: 'not-logged-in' })));
  assert.deepEqual(codex, {
    ok: false,
    line: 'not logged in; run `codex login`',
    resolvedPath: join(SHIMS_DIR, 'codex'),
  });
  const agy = await cliHealth(AGY_SPEC, ctx(shimEnv({ SHIM_MODE: 'not-logged-in' })));
  assert.deepEqual(agy, {
    ok: false,
    line: 'not logged in; run `agy login`',
    resolvedPath: join(SHIMS_DIR, 'agy'),
  });
});

test('SHIM_MODE=timeout is killed after healthTimeoutMs and reported as timed out', async () => {
  const started = performance.now();
  const health = await cliHealth(CODEX_SPEC, ctx(shimEnv({ SHIM_MODE: 'timeout' })));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `health check must settle within 2 s, took ${Math.round(elapsed)} ms`);
  assert.ok(
    health.line.startsWith('status check timed out after 300 ms'),
    `unexpected line: ${health.line}`,
  );
  assert.equal(health.line, 'status check timed out after 300 ms; run `codex login status` yourself');
  assert.equal(health.ok, false);
  assert.equal(health.resolvedPath, join(SHIMS_DIR, 'codex'));
});

test('an unexpected exit code is reported with the command to run by hand', async () => {
  const codex = await cliHealth(CODEX_SPEC, ctx(shimEnv({ SHIM_MODE: 'bogus' })));
  assert.ok(codex.line.startsWith('status check failed (exit 3)'), `unexpected line: ${codex.line}`);
  assert.equal(codex.line, 'status check failed (exit 3); run `codex login status` yourself');
  assert.equal(codex.ok, false);
  const agy = await cliHealth(AGY_SPEC, ctx(shimEnv({ SHIM_MODE: 'bogus' })));
  assert.equal(agy.line, 'status check failed (exit 3); run `agy login --status` yourself');
});

test('runStatus maps a binary that cannot start to spawn-error and healthLine names the path', async () => {
  const bogusPath = join(tmp, 'does-not-exist');
  const outcome = await runStatus(bogusPath, ['login', 'status'], 300, cleanEnv());
  assert.deepEqual(outcome, { kind: 'spawn-error', code: 'ENOENT' });
  assert.equal(
    healthLine(CODEX_SPEC, { path: bogusPath }, outcome),
    `status check could not start (ENOENT); check that ${bogusPath} is executable`,
  );
});

test('runStatus reports a hung shim as timeout with the configured ms', async () => {
  const started = performance.now();
  const outcome = await runStatus(
    join(SHIMS_DIR, 'agy'),
    ['login', '--status'],
    200,
    shimEnv({ SHIM_MODE: 'timeout' }),
  );
  assert.ok(performance.now() - started < 2000, 'runStatus must settle within 2 s');
  assert.deepEqual(outcome, { kind: 'timeout', timeoutMs: 200 });
});

test('healthLine covers every outcome with fixed text', () => {
  const found = { path: '/x/codex' };
  const cases: Array<[StatusOutcome, string]> = [
    [{ kind: 'exit', code: 0, signal: null }, 'ready'],
    [{ kind: 'exit', code: 1, signal: null }, 'not logged in; run `codex login`'],
    [
      { kind: 'exit', code: 127, signal: null },
      'status check failed (exit 127); run `codex login status` yourself',
    ],
    [
      { kind: 'exit', code: null, signal: 'SIGTERM' },
      'status check failed (exit SIGTERM); run `codex login status` yourself',
    ],
    [
      { kind: 'timeout', timeoutMs: 5000 },
      'status check timed out after 5000 ms; run `codex login status` yourself',
    ],
    [
      { kind: 'spawn-error', code: 'EACCES' },
      'status check could not start (EACCES); check that /x/codex is executable',
    ],
  ];
  for (const [outcome, expected] of cases) {
    assert.equal(healthLine(CODEX_SPEC, found, outcome), expected);
  }
  assert.equal(healthLine(CODEX_SPEC, { error: 'not-found' }), CODEX_NOT_FOUND);
  assert.equal(healthLine(AGY_SPEC, { error: 'not-found' }), AGY_NOT_FOUND);
  for (const [, line] of cases) assert.ok(!line.includes('@'), 'no account details in health lines');
});

test('health is cached per binary until clearHealthCache; only the status argv is ever spawned', async () => {
  const log = join(tmp, `shim-${process.pid}.log`);
  const context = ctx(shimEnv({ SHIM_LOG: log }));

  await cliHealth(CODEX_SPEC, context);
  await cliHealth(CODEX_SPEC, context);
  assert.equal(readFileSync(log, 'utf8'), 'codex login status\n', 'second call must hit the cache');

  clearHealthCache();
  await cliHealth(CODEX_SPEC, context);
  assert.equal(readFileSync(log, 'utf8'), 'codex login status\ncodex login status\n');
});

test('concurrent callers share one in-flight status process', async () => {
  const log = join(tmp, `shim-concurrent-${process.pid}.log`);
  const context = ctx(shimEnv({ SHIM_LOG: log }));
  const results = await Promise.all([cliHealth(AGY_SPEC, context), cliHealth(AGY_SPEC, context)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(readFileSync(log, 'utf8'), 'agy login --status\n');
});

test('healthCacheMs: 0 disables the cache', async () => {
  const log = join(tmp, `shim-nocache-${process.pid}.log`);
  const context = ctx(shimEnv({ SHIM_LOG: log }), { healthCacheMs: 0 });
  await cliHealth(CODEX_SPEC, context);
  await cliHealth(CODEX_SPEC, context);
  assert.equal(readFileSync(log, 'utf8'), 'codex login status\ncodex login status\n');
});

test('a fresh computation logs one fixed health line to stderr; a cached one logs nothing', async (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  const context = ctx(shimEnv());
  await cliHealth(CODEX_SPEC, context);
  assert.equal(error.mock.callCount(), 1);
  assert.deepEqual(error.mock.calls[0]?.arguments, ['[sidequest-mcp] health codex: ready']);
  await cliHealth(CODEX_SPEC, context);
  assert.equal(error.mock.callCount(), 1);
});
