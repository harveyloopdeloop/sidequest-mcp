import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_STDERR_TAIL_CHARS,
  DEFAULT_STDOUT_CAP_BYTES,
  clipTail,
  killGroup,
  redactEmails,
  runCommand,
  withTempCwd,
  type RunOptions,
  type RunOutcome,
} from '../src/subprocess.ts';
import { CLEAN_PATH, SHIMS_DIR } from './helpers/client.ts';

/**
 * Runner unit tests (D021: the module is imported directly, no server).
 * Process death is asserted by polling `process.kill(pid, 0)` for ESRCH with
 * the pids the shims write to SHIM_LOG, never by a single `ps` scan (a pid can
 * still be listed while dying). Timing assertions are loose on purpose: the
 * point is "seconds, not the 30 or 60 s the helper would sleep".
 */

const SH = '/bin/sh';
const CODEX = join(SHIMS_DIR, 'codex');
const AGY = join(SHIMS_DIR, 'agy');

/** A fresh scratch directory per case, removed when the case ends. */
function caseDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-subprocess-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface RunCase extends Partial<RunOptions> {
  argv: readonly string[];
}

/** `runCommand` with test defaults: /bin/sh, a clean PATH, a 10 s timeout, a private cwd. */
function run(t: TestContext, c: RunCase): Promise<RunOutcome> {
  const { env, ...rest } = c;
  return runCommand({
    path: SH,
    cwd: caseDir(t),
    timeoutMs: 10_000,
    label: 'test',
    ...rest,
    env: { PATH: CLEAN_PATH, ...env },
  });
}

function sh(script: string): readonly string[] {
  return ['-c', script];
}

function assertKind<K extends RunOutcome['kind']>(
  outcome: RunOutcome,
  kind: K,
): Extract<RunOutcome, { kind: K }> {
  assert.equal(outcome.kind, kind, `expected ${kind}, got ${JSON.stringify(outcome)}`);
  return outcome as Extract<RunOutcome, { kind: K }>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/** Poll until `pid` is gone (ESRCH); fail after `ms`. */
async function waitDead(pid: number, ms: number): Promise<void> {
  const deadline = performance.now() + ms;
  while (isAlive(pid)) {
    if (performance.now() > deadline) throw new Error(`pid ${pid} is still alive after ${ms} ms`);
    await sleep(20);
  }
}

function logLines(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.length > 0) : [];
}

/** Poll SHIM_LOG until a line matches `re`; fail after `ms`. */
async function waitForLogLine(log: string, re: RegExp, ms: number): Promise<string> {
  const deadline = performance.now() + ms;
  for (;;) {
    const line = logLines(log).find((entry) => re.test(entry));
    if (line !== undefined) return line;
    if (performance.now() > deadline) throw new Error(`no line matching ${re} in ${log} after ${ms} ms`);
    await sleep(20);
  }
}

/** The two pids from the shim's `pids <exec'd sleep> <background sleep>` line. */
function shimPids(log: string): [number, number] {
  const line = logLines(log).find((entry) => entry.startsWith('pids '));
  assert.ok(line, `SHIM_LOG must contain a pids line; got ${JSON.stringify(logLines(log))}`);
  const [, a, b] = line.split(' ');
  const pids: [number, number] = [Number(a), Number(b)];
  assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 1), `bad pids line: ${line}`);
  return pids;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('defaults: 4 MiB stdout cap, 4000-char stderr tail, 1000 ms drain grace', () => {
  assert.equal(DEFAULT_STDOUT_CAP_BYTES, 4 * 1024 * 1024);
  assert.equal(DEFAULT_STDERR_TAIL_CHARS, 4000);
  assert.equal(DEFAULT_DRAIN_GRACE_MS, 1000);
});

test('redactEmails replaces every email-like token and keeps the rest of the line', () => {
  assert.equal(redactEmails('Signed in as a@b.com (Google OAuth).'), 'Signed in as <redacted> (Google OAuth).');
  assert.equal(redactEmails('x@y.z and p.q+r@host'), '<redacted> and <redacted>');
  assert.equal(redactEmails('no address here'), 'no address here');
  assert.equal(redactEmails(''), '');
});

test('clipTail keeps the last max characters and handles short text and max <= 0', () => {
  assert.equal(clipTail('abcdef', 3), 'def');
  assert.equal(clipTail('ab', 3), 'ab');
  assert.equal(clipTail('abc', 3), 'abc');
  assert.equal(clipTail('abc', 0), '');
  assert.equal(clipTail('abc', -1), '');
});

test('killGroup refuses non-positive pids and swallows ESRCH for a pid that is gone', async (t) => {
  // pid 0 would signal this test process's own group: it must be a no-op.
  assert.doesNotThrow(() => killGroup(0));
  assert.doesNotThrow(() => killGroup(-1));
  assert.doesNotThrow(() => killGroup(1.5));
  const outcome = assertKind(await run(t, { argv: sh('echo $$') }), 'exit');
  const pid = Number(outcome.stdout.trim());
  await waitDead(pid, 2000);
  assert.doesNotThrow(() => killGroup(pid));
});

// ---------------------------------------------------------------------------
// runCommand: exit paths
// ---------------------------------------------------------------------------

test('ok exit: code 0, captured stdout, stderr tail, duration', async (t) => {
  const outcome = assertKind(await run(t, { argv: sh('echo out; echo err >&2') }), 'exit');
  assert.equal(outcome.code, 0);
  assert.equal(outcome.signal, null);
  assert.equal(outcome.stdout, 'out\n');
  assert.ok(outcome.stderrTail.includes('err'), `stderr tail must contain err: ${JSON.stringify(outcome.stderrTail)}`);
  assert.equal(typeof outcome.durationMs, 'number');
  assert.ok(outcome.durationMs >= 0 && Number.isInteger(outcome.durationMs));
});

test('a non-zero exit code is reported with signal null', async (t) => {
  const outcome = assertKind(await run(t, { argv: sh('exit 7') }), 'exit');
  assert.equal(outcome.code, 7);
  assert.equal(outcome.signal, null);
  assert.equal(outcome.stdout, '');
});

test('spawn-error with code ENOENT for a path that does not exist', async (t) => {
  const outcome = await run(t, { path: join(caseDir(t), 'does-not-exist'), argv: ['x'] });
  assert.deepEqual(outcome, { kind: 'spawn-error', code: 'ENOENT' });
});

test('spawn-error with code ENOENT when the cwd does not exist', async (t) => {
  const outcome = await run(t, { argv: sh('true'), cwd: join(caseDir(t), 'vanished') });
  assert.deepEqual(outcome, { kind: 'spawn-error', code: 'ENOENT' });
});

test('stderr tail is clipped to stderrTailChars and keeps the last characters', async (t) => {
  // 300 lines of 5 chars ("0000\n" .. "0299\n") = 1500 chars; keep the last 100 = lines 0280..0299.
  const script = 'i=0; while [ $i -lt 300 ]; do printf "%04d\\n" $i >&2; i=$((i+1)); done';
  const outcome = assertKind(await run(t, { argv: sh(script), stderrTailChars: 100 }), 'exit');
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderrTail.length, 100);
  const expected = Array.from({ length: 20 }, (_, i) => `${String(280 + i).padStart(4, '0')}\n`).join('');
  assert.equal(outcome.stderrTail, expected);
});

test('stderr tail is redacted: an account email never reaches the outcome', async (t) => {
  const outcome = assertKind(
    await run(t, { argv: sh('echo "Signed in as a@b.com (Google OAuth)." >&2') }),
    'exit',
  );
  assert.equal(outcome.stderrTail, 'Signed in as <redacted> (Google OAuth).\n');
  assert.ok(!outcome.stderrTail.includes('@'));
});

test('stdin is ignored by default: cat sees EOF at once and the run settles quickly', async (t) => {
  const started = performance.now();
  const outcome = assertKind(await run(t, { argv: sh('cat; echo done') }), 'exit');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `must settle well under 5 s, took ${Math.round(elapsed)} ms`);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stdout, 'done\n');
});

test('stdinText is written to the child and the pipe is closed afterwards', async (t) => {
  const outcome = assertKind(await run(t, { argv: sh('cat; echo done'), stdinText: 'hello\n' }), 'exit');
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stdout, 'hello\ndone\n');
});

// ---------------------------------------------------------------------------
// runCommand: kill paths (timeout, abort, overflow, lingering grandchild)
// ---------------------------------------------------------------------------

test('timeout: the codex shim group (exec\'d sleep + background sleep) is killed and reported as timeout', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const started = performance.now();
  const outcome = assertKind(
    await run(t, {
      path: CODEX,
      argv: ['exec', '--json', '-o', join(dir, 'last-message.md'), '--', 'hi'],
      env: { SHIM_MODE: 'timeout', SHIM_LOG: log },
      cwd: dir,
      timeoutMs: 300,
      label: 'codex',
    }),
    'timeout',
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `timeout must settle within 5 s, took ${Math.round(elapsed)} ms`);
  assert.equal(outcome.timeoutMs, 300);
  assert.equal(typeof outcome.durationMs, 'number');
  assert.equal(typeof outcome.stderrTail, 'string');
  const [execd, helper] = shimPids(log);
  await waitDead(execd, 2000);
  await waitDead(helper, 2000);
  assert.equal(existsSync(join(dir, 'last-message.md')), false, 'the timeout branch writes no answer file');
});

test('timeout: the agy shim stderr tail is attached and redacted (no @)', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const outcome = assertKind(
    await run(t, {
      path: AGY,
      argv: ['-p', 'hi', '--output-format', 'json'],
      env: { SHIM_MODE: 'timeout', SHIM_LOG: log },
      cwd: dir,
      timeoutMs: 300,
      label: 'agy',
    }),
    'timeout',
  );
  assert.ok(outcome.stderrTail.includes('Signed in as <redacted>'), `tail: ${JSON.stringify(outcome.stderrTail)}`);
  assert.ok(!outcome.stderrTail.includes('@'), 'the account email must be redacted');
  const [execd, helper] = shimPids(log);
  await waitDead(execd, 2000);
  await waitDead(helper, 2000);
});

test('abort: an AbortSignal kills the whole shim group and reports aborted', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const ac = new AbortController();
  const started = performance.now();
  const pending = run(t, {
    path: CODEX,
    argv: ['exec', '--json', '-o', join(dir, 'last-message.md'), '--', 'hi'],
    env: { SHIM_MODE: 'timeout', SHIM_LOG: log },
    cwd: dir,
    timeoutMs: 10_000,
    signal: ac.signal,
    label: 'codex',
  });
  // Abort after 100 ms, once the shim has started both sleeps (so there is something to kill).
  await Promise.all([sleep(100), waitForLogLine(log, /^pids /, 3000)]);
  ac.abort();
  const outcome = assertKind(await pending, 'aborted');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `abort must settle within 5 s, took ${Math.round(elapsed)} ms`);
  assert.equal(typeof outcome.durationMs, 'number');
  const [execd, helper] = shimPids(log);
  await waitDead(execd, 2000);
  await waitDead(helper, 2000);
});

test('an already-aborted signal returns aborted without spawning anything', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const ac = new AbortController();
  ac.abort();
  const outcome = await run(t, {
    path: CODEX,
    argv: ['exec', '--', 'hi'],
    env: { SHIM_MODE: 'ok', SHIM_LOG: log },
    cwd: dir,
    signal: ac.signal,
  });
  assert.deepEqual(outcome, { kind: 'aborted', stderrTail: '', durationMs: 0 });
  assert.equal(existsSync(log), false, 'no shim invocation may be logged');
});

test('a lingering grandchild holding the pipes does not delay the exit outcome past the drain grace, and is killed', async (t) => {
  const started = performance.now();
  const outcome = assertKind(await run(t, { argv: sh('sleep 30 & echo $!') }), 'exit');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `must settle within the drain grace, took ${Math.round(elapsed)} ms`);
  assert.equal(outcome.code, 0);
  const grandchild = Number(outcome.stdout.trim());
  assert.ok(Number.isInteger(grandchild) && grandchild > 1, `stdout must be the sleep pid: ${outcome.stdout}`);
  await waitDead(grandchild, 2000);
});

test('stdout above stdoutCapBytes kills the group and reports output-overflow', async (t) => {
  const outcome = assertKind(
    await run(t, { argv: sh('yes | head -c 200000'), stdoutCapBytes: 1000 }),
    'output-overflow',
  );
  assert.equal(outcome.capBytes, 1000);
  assert.equal(typeof outcome.durationMs, 'number');
  assert.equal(typeof outcome.stderrTail, 'string');
});

// ---------------------------------------------------------------------------
// withTempCwd
// ---------------------------------------------------------------------------

test('withTempCwd gives the child a private directory under the prefix and removes it afterwards', async (t) => {
  let seen = '';
  const result = await withTempCwd('sidequest-ask-', async (dir) => {
    seen = dir;
    assert.ok(basename(dir).startsWith('sidequest-ask-'), dir);
    assert.ok(existsSync(dir));
    const outcome = assertKind(await run(t, { argv: sh('pwd -P'), cwd: dir }), 'exit');
    const printed = outcome.stdout.trim();
    assert.ok(basename(printed).startsWith('sidequest-ask-'), printed);
    assert.equal(printed, realpathSync(dir));
    return 'done';
  });
  assert.equal(result, 'done');
  assert.ok(seen.length > 0);
  assert.equal(existsSync(seen), false, 'the temp cwd must be gone after the call');
});

test('withTempCwd removes the directory when fn throws and the error propagates', async () => {
  let seen = '';
  await assert.rejects(
    withTempCwd('sidequest-ask-', async (dir) => {
      seen = dir;
      throw new Error('boom');
    }),
    { message: 'boom' },
  );
  assert.ok(seen.length > 0);
  assert.equal(existsSync(seen), false);
});

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

test('exactly one stderr log line per run, naming the label and the kind, never the output', async (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  const outcome = assertKind(
    await run(t, { argv: sh('echo secret-stdout-text; echo secret-stderr-text >&2'), label: 'my-label' }),
    'exit',
  );
  assert.equal(outcome.stdout, 'secret-stdout-text\n');
  assert.equal(error.mock.callCount(), 1);
  const args = error.mock.calls[0]?.arguments ?? [];
  assert.equal(args.length, 1);
  const line = String(args[0]);
  assert.match(line, /^\[sidequest-mcp\] ask my-label: exit in \d+ ms$/);
  assert.ok(!line.includes('secret-stdout-text'));
  assert.ok(!line.includes('secret-stderr-text'));
});

// ---------------------------------------------------------------------------
// Shim protocol (the fake CLIs the S02 ask tests drive)
// ---------------------------------------------------------------------------

test('shim protocol: codex exec in ok mode writes the -o file, prints JSONL, logs argv and cwd', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const answerFile = join(dir, 'last-message.md');
  const outcome = assertKind(
    await run(t, {
      path: CODEX,
      argv: ['exec', '--json', '-o', answerFile, '--', 'hi there'],
      env: { SHIM_MODE: 'ok', SHIM_LOG: log },
      cwd: dir,
      label: 'codex',
    }),
    'exit',
  );
  assert.equal(outcome.code, 0);
  assert.equal(readFileSync(answerFile, 'utf8'), 'Shim codex answer: hi there\nSource: https://example.com/shim');
  const stdoutLines = outcome.stdout.split('\n').filter((line) => line.length > 0);
  assert.equal(stdoutLines.length, 2);
  for (const line of stdoutLines) assert.equal((JSON.parse(line) as { type: string }).type, 'shim');
  const lines = logLines(log);
  assert.equal(lines[0], `codex exec --json -o ${answerFile} -- hi there`);
  assert.ok(lines[1]?.startsWith('cwd '), `second log line must be the cwd: ${lines[1]}`);
  assert.equal(lines[1]?.slice('cwd '.length), realpathSync(dir));
});

test('shim protocol: agy -p in ok mode prints a JSON envelope with response and logs cwd', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const outcome = assertKind(
    await run(t, {
      path: AGY,
      argv: ['-p', 'hi there', '--output-format', 'json'],
      env: { SHIM_MODE: 'ok', SHIM_LOG: log },
      cwd: dir,
      label: 'agy',
    }),
    'exit',
  );
  assert.equal(outcome.code, 0);
  const envelope = JSON.parse(outcome.stdout) as Record<string, unknown>;
  assert.equal(envelope.conversation_id, 'shim-conv');
  assert.equal(envelope.status, 'SUCCESS');
  assert.equal('denied_actions' in envelope, false, 'a clean real turn has no denied_actions key');
  assert.ok(String(envelope.response).startsWith('Shim agy answer'), String(envelope.response));
  assert.equal(envelope.error, '');
  const lines = logLines(log);
  assert.equal(lines[0], 'agy -p hi there --output-format json');
  assert.equal(lines[1], `cwd ${realpathSync(dir)}`);
});

test('shim protocol: malformed modes print garbage and exit 0; codex writes no answer file', async (t) => {
  const dir = caseDir(t);
  const answerFile = join(dir, 'last-message.md');
  const codex = assertKind(
    await run(t, {
      path: CODEX,
      argv: ['exec', '--json', '-o', answerFile, '--', 'hi'],
      env: { SHIM_MODE: 'malformed' },
      cwd: dir,
    }),
    'exit',
  );
  assert.equal(codex.code, 0);
  assert.equal(codex.stdout, 'garbage\n');
  assert.equal(existsSync(answerFile), false);

  const agy = assertKind(
    await run(t, { path: AGY, argv: ['-p', 'hi'], env: { SHIM_MODE: 'malformed' }, cwd: dir }),
    'exit',
  );
  assert.equal(agy.code, 0);
  assert.equal(agy.stdout, 'this is not json\n');
  assert.throws(() => JSON.parse(agy.stdout));
});

test('shim protocol: not-logged-in modes exit 1 with the login text on stderr', async (t) => {
  const codex = assertKind(
    await run(t, { path: CODEX, argv: ['exec', '--', 'hi'], env: { SHIM_MODE: 'not-logged-in' } }),
    'exit',
  );
  assert.equal(codex.code, 1);
  assert.equal(codex.stdout, '');
  assert.equal(codex.stderrTail, 'Not logged in\n');

  const agy = assertKind(
    await run(t, { path: AGY, argv: ['-p', 'hi'], env: { SHIM_MODE: 'not-logged-in' } }),
    'exit',
  );
  assert.equal(agy.code, 1);
  assert.equal(agy.stdout, '');
  assert.equal(agy.stderrTail, "Error: not signed in; run 'antigravity login' to sign in\n");
});

test('shim protocol: an unknown SHIM_MODE exits 3 on both ask branches', async (t) => {
  const codex = assertKind(
    await run(t, { path: CODEX, argv: ['exec', '--', 'hi'], env: { SHIM_MODE: 'bogus' } }),
    'exit',
  );
  assert.equal(codex.code, 3);
  const agy = assertKind(await run(t, { path: AGY, argv: ['-p', 'hi'], env: { SHIM_MODE: 'bogus' } }), 'exit');
  assert.equal(agy.code, 3);
});

test('shim protocol: the S01 status branches and log line are unchanged', async (t) => {
  const dir = caseDir(t);
  const log = join(dir, 'shim.log');
  const codex = assertKind(
    await run(t, { path: CODEX, argv: ['login', 'status'], env: { SHIM_MODE: 'ok', SHIM_LOG: log }, cwd: dir }),
    'exit',
  );
  assert.equal(codex.code, 0);
  assert.equal(codex.stdout, 'Logged in using ChatGPT\n');
  const agy = assertKind(
    await run(t, { path: AGY, argv: ['login', '--status'], env: { SHIM_MODE: 'ok', SHIM_LOG: log }, cwd: dir }),
    'exit',
  );
  assert.equal(agy.code, 0);
  assert.equal(agy.stdout, 'Signed in as shim@example.com (Google OAuth).\n');
  // Status calls log only the argv line (no cwd line): the S01 health tests pin this exact content.
  assert.deepEqual(logLines(log), ['codex login status', 'agy login --status']);
  const unsupported = assertKind(await run(t, { path: CODEX, argv: ['frobnicate'], cwd: dir }), 'exit');
  assert.equal(unsupported.code, 2);
});
