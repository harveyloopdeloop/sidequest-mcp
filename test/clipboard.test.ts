import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  CLIPBOARD_BIN,
  CLIPBOARD_DRAIN_MS,
  CLIPBOARD_TIMEOUT_MS,
  copyToClipboard,
  describeClipboard,
  findOnPath,
  type ClipboardOutcome,
} from '../src/clipboard.ts';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import type { ProviderContext } from '../src/providers/types.ts';
import { NO_CLIPBOARD_PATH, SHIMS_DIR, clipboardShimPath } from './helpers/client.ts';

/**
 * Clipboard unit tests (D021: the module is imported directly). SAFETY: the
 * real `/usr/bin/pbcopy` would overwrite the developer's clipboard, so no
 * case here may put `/usr/bin` on PATH. The module-level assertions below
 * stop the whole file if a helper ever drifts; `pbpaste | shasum` before and
 * after `npm test` is the slice-level proof.
 */

assert.ok(!clipboardShimPath().split(':').includes('/usr/bin'), 'clipboardShimPath() must never contain /usr/bin');
assert.ok(!NO_CLIPBOARD_PATH.split(':').includes('/usr/bin'), 'NO_CLIPBOARD_PATH must never contain /usr/bin');

const SHIM = join(SHIMS_DIR, 'pbcopy');

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-clipboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(env: NodeJS.ProcessEnv, overrides: Partial<Config> = {}, signal?: AbortSignal): ProviderContext {
  const c: ProviderContext = { config: { ...DEFAULT_CONFIG, clipboard: true, ...overrides }, env };
  if (signal) c.signal = signal;
  return c;
}

function shimEnv(log: string, mode?: string): NodeJS.ProcessEnv {
  return { PATH: clipboardShimPath(), SHIM_LOG: log, ...(mode === undefined ? {} : { SHIM_CLIP_MODE: mode }) };
}

function logLines(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.length > 0) : [];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitDead(pid: number, ms: number): Promise<void> {
  const deadline = performance.now() + ms;
  while (isAlive(pid)) {
    if (performance.now() > deadline) throw new Error(`pid ${pid} is still alive after ${ms} ms`);
    await sleep(20);
  }
}

// ---------------------------------------------------------------------------
// Safety and constants
// ---------------------------------------------------------------------------

test('the test PATHs never contain /usr/bin (the real pbcopy) and the shim is where clipboardShimPath() says', () => {
  assert.ok(!clipboardShimPath().split(':').includes('/usr/bin'));
  assert.ok(!NO_CLIPBOARD_PATH.split(':').includes('/usr/bin'));
  assert.equal(NO_CLIPBOARD_PATH, '/bin');
  assert.equal(clipboardShimPath(), `${SHIMS_DIR}:/bin`);
  assert.ok(existsSync(SHIM), `${SHIM} must exist`);
});

test('constants: 3 s timeout, 200 ms drain, pbcopy', () => {
  assert.equal(CLIPBOARD_TIMEOUT_MS, 3000);
  assert.equal(CLIPBOARD_DRAIN_MS, 200);
  assert.equal(CLIPBOARD_BIN, 'pbcopy');
});

test('describeClipboard phrases', () => {
  assert.equal(describeClipboard({ kind: 'copied' }), 'copied');
  assert.equal(describeClipboard({ kind: 'disabled' }), 'disabled (SIDEQUEST_CLIPBOARD=0)');
  assert.equal(describeClipboard({ kind: 'skipped' }), 'skipped (no pbcopy on PATH)');
  assert.equal(describeClipboard({ kind: 'failed', reason: 'timeout' }), 'failed (timeout)');
  assert.equal(describeClipboard({ kind: 'failed', reason: 'spawn-error ENOENT' }), 'failed (spawn-error ENOENT)');
});

// ---------------------------------------------------------------------------
// findOnPath
// ---------------------------------------------------------------------------

test('findOnPath finds the shim on clipboardShimPath(), nothing on NO_CLIPBOARD_PATH, empty or undefined PATH', () => {
  assert.equal(findOnPath('pbcopy', clipboardShimPath()), SHIM);
  assert.equal(findOnPath('pbcopy', NO_CLIPBOARD_PATH), undefined);
  assert.equal(findOnPath('pbcopy', ''), undefined);
  assert.equal(findOnPath('pbcopy', undefined), undefined);
  assert.equal(findOnPath('pbcopy', `::${NO_CLIPBOARD_PATH}::`), undefined, 'empty entries are skipped, not treated as cwd');
  assert.equal(findOnPath('sh', NO_CLIPBOARD_PATH), '/bin/sh');
});

test('findOnPath skips a non-executable file and a directory of the same name placed first on PATH', (t) => {
  const dir = scratch(t);
  const plain = join(dir, 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, 'pbcopy'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(plain, 'pbcopy'), 0o644);
  const asDir = join(dir, 'asdir');
  mkdirSync(join(asDir, 'pbcopy'), { recursive: true });
  assert.equal(findOnPath('pbcopy', `${plain}:${asDir}:${clipboardShimPath()}`), SHIM);
  assert.equal(findOnPath('pbcopy', `${plain}:${asDir}:${NO_CLIPBOARD_PATH}`), undefined);
});

// ---------------------------------------------------------------------------
// copyToClipboard
// ---------------------------------------------------------------------------

test('disabled: config.clipboard false returns disabled and starts nothing, even with the shim on PATH', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const outcome = await copyToClipboard('text\n', ctx(shimEnv(log), { clipboard: false }));
  assert.deepEqual(outcome, { kind: 'disabled' });
  assert.equal(existsSync(log), false, 'the shim must not have run');
  assert.equal(existsSync(`${log}.clip`), false);
});

test('skipped: no pbcopy on PATH (NO_CLIPBOARD_PATH, empty and undefined PATH)', async () => {
  assert.deepEqual(await copyToClipboard('text', ctx({ PATH: NO_CLIPBOARD_PATH })), { kind: 'skipped' });
  assert.deepEqual(await copyToClipboard('text', ctx({ PATH: '' })), { kind: 'skipped' });
  assert.deepEqual(await copyToClipboard('text', ctx({})), { kind: 'skipped' });
});

test('copied: the shim receives exactly the text on stdin with no arguments, and the runner logs one clipboard line', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const error = t.mock.method(console, 'error', () => undefined);
  const text = '# Prompt\n\n中文 and a trailing newline\n';
  const outcome = await copyToClipboard(text, ctx(shimEnv(log)));
  assert.deepEqual(outcome, { kind: 'copied' });
  assert.deepEqual(logLines(log), ['pbcopy ']);
  const clip = readFileSync(`${log}.clip`);
  assert.ok(Buffer.from(text, 'utf8').equals(clip), `clipboard bytes differ: ${JSON.stringify(clip.toString('utf8'))}`);
  assert.equal(clip.toString('utf8'), text);
  assert.equal(error.mock.callCount(), 1);
  const line = String(error.mock.calls[0]?.arguments[0]);
  assert.match(line, /^\[sidequest-mcp\] clipboard pbcopy: exit in \d+ ms$/);
  assert.ok(!line.includes('Prompt'), 'the log line must not carry the text');
});

test('timeout: a hung pbcopy is killed after CLIPBOARD_TIMEOUT_MS and reported as failed (timeout)', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const started = performance.now();
  const outcome = await copyToClipboard('text\n', ctx(shimEnv(log, 'timeout')));
  const elapsed = performance.now() - started;
  assert.deepEqual(outcome, { kind: 'failed', reason: 'timeout' });
  assert.equal(describeClipboard(outcome), 'failed (timeout)');
  assert.ok(elapsed >= CLIPBOARD_TIMEOUT_MS - 50, `must wait for the timeout, took ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < CLIPBOARD_TIMEOUT_MS + 2000, `must settle soon after the timeout, took ${Math.round(elapsed)} ms`);
  const pidsLine = logLines(log).find((line) => line.startsWith('pids '));
  assert.ok(pidsLine, `SHIM_LOG must contain a pids line; got ${JSON.stringify(logLines(log))}`);
  const pid = Number(pidsLine.slice('pids '.length));
  assert.ok(Number.isInteger(pid) && pid > 1, pidsLine);
  await waitDead(pid, 2000);
});

test('fail: exit 1 is failed (exit 1); the shim stderr (with an email) never reaches the outcome', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const outcome = await copyToClipboard('text\n', ctx(shimEnv(log, 'fail')));
  assert.deepEqual(outcome, { kind: 'failed', reason: 'exit 1' });
  const described = describeClipboard(outcome);
  assert.equal(described, 'failed (exit 1)');
  assert.ok(!described.includes('@'));
  assert.ok(!JSON.stringify(outcome).includes('@'));
  assert.ok(!JSON.stringify(outcome).includes('shim pbcopy failed'));
  assert.deepEqual(logLines(log), ['pbcopy ']);
});

test('unknown SHIM_CLIP_MODE: exit 3 is failed (exit 3)', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const outcome: ClipboardOutcome = await copyToClipboard('text\n', ctx(shimEnv(log, 'bogus')));
  assert.deepEqual(outcome, { kind: 'failed', reason: 'exit 3' });
});

test('aborted: an already-aborted signal is failed (aborted) and starts nothing', async (t) => {
  const log = join(scratch(t), 'shim.log');
  const ac = new AbortController();
  ac.abort();
  const outcome = await copyToClipboard('text\n', ctx(shimEnv(log), {}, ac.signal));
  assert.deepEqual(outcome, { kind: 'failed', reason: 'aborted' });
  assert.equal(describeClipboard(outcome), 'failed (aborted)');
  assert.equal(existsSync(log), false, 'no shim invocation may be logged');
});

test('spawn failure: a pbcopy on PATH that cannot be started is failed (spawn-error ...), never a throw', async (t) => {
  const dir = scratch(t);
  // An executable with an interpreter that does not exist: exec fails with ENOENT.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pbcopy'), `#!${join(dir, 'no-such-interpreter')}\n`);
  chmodSync(join(bin, 'pbcopy'), 0o755);
  const outcome = await copyToClipboard('text\n', ctx({ PATH: `${bin}:${NO_CLIPBOARD_PATH}` }));
  assert.equal(outcome.kind, 'failed');
  assert.ok(
    outcome.kind === 'failed' && /^(spawn-error [A-Z]+|exit \d+|signal \w+)$/.test(outcome.reason),
    `reason must be a short runner reason, got ${JSON.stringify(outcome)}`,
  );
});
