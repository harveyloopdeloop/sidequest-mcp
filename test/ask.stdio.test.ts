import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withPreamble } from '../src/providers/ask-preamble.ts';
import { SHIMS_DIR, connectClient, shimPath, type ConnectedClient } from './helpers/client.ts';

/**
 * `ask` end to end over stdio through the official SDK client, against the
 * `codex` / `agy` shims (test/shims). Every test connects its own server, so
 * the per-binary health cache never crosses tests. `SHIM_MODE` drives the
 * status check and `SHIM_ASK_MODE` the `exec` / `-p` branch, so the health
 * gate can pass while the ask run hangs (`timeout`) or prints garbage
 * (`malformed`). Process death is asserted by polling `process.kill(pid, 0)`
 * for ESRCH with the pids the shims write to SHIM_LOG.
 */

const EMAIL = 'shim@example.com';
const PROMPT = 'What is new?';
/** The prompt element the shims receive: the server preamble, the label, then the caller's text (D047). */
const SENT_PROMPT = withPreamble(PROMPT);
const CODEX_EXEC_LINE = new RegExp(
  '^codex exec --web-search live --sandbox read-only --ephemeral --skip-git-repo-check --json ' +
    '--disable shell_tool --disable unified_exec -c approval_policy="never" -o (\\S+)/last-message\\.md -- ' +
    `${escapeRegExp(SENT_PROMPT)}$`,
);
const AGY_P_LINE = `agy -p ${SENT_PROMPT} --output-format json --print-timeout 1195s --disable-slash-commands`;
/** The codex shim echoes its prompt element, preamble included. */
const CODEX_ANSWER = `Shim codex answer: ${SENT_PROMPT}\nSource: https://example.com/shim`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CLI_CASES = [
  { id: 'codex-cli', bin: 'codex', statusLine: 'codex login status', login: 'codex login', cask: 'codex' },
  { id: 'gemini-cli', bin: 'agy', statusLine: 'agy login --status', login: 'agy login', cask: 'antigravity-cli' },
] as const;
const APP_IDS = ['chatgpt-app', 'gemini-app', 'claude-app'] as const;

interface AskOkJson {
  ok: true;
  provider: string;
  text: string;
  totalChars: number;
  meta: Record<string, unknown>;
}

interface ErrorJson {
  ok: false;
  error: string;
  message: string;
  fix: string;
}

interface ProviderRow {
  id: string;
  auth: string;
  capabilities: unknown[];
}

/** A scratch path for the shim log, removed with the test. */
function shimLogPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-asklog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'shim.log');
}

/** Shim environment for a server: shims on PATH, status healthy unless overridden. */
function shimEnv(log: string | undefined, overrides: Record<string, string> = {}): Record<string, string> {
  return { PATH: shimPath(), SHIM_MODE: 'ok', ...(log === undefined ? {} : { SHIM_LOG: log }), ...overrides };
}

/** SHIM_LOG lines in append order (unsorted: the order is part of what is asserted). */
function logLines(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.length > 0) : [];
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
    if (performance.now() > deadline) assert.fail(`pid ${pid} is still alive after ${ms} ms`);
    await sleep(20);
  }
}

/** Poll until `check` holds; fail after `ms`. */
async function waitFor(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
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

/** The logged `cwd <realpath>` of the shim run; the directory must be gone after the call. */
function loggedCwd(log: string): string {
  const line = logLines(log).find((entry) => entry.startsWith('cwd '));
  assert.ok(line, `SHIM_LOG must contain a cwd line; got ${JSON.stringify(logLines(log))}`);
  return line.slice('cwd '.length);
}

async function askOk(c: ConnectedClient, args: Record<string, unknown>): Promise<{ text: string; json: AskOkJson }> {
  const res = await c.callJson('ask', args);
  assert.equal(res.isError, false, res.text);
  const json = res.json as AskOkJson;
  assert.equal(json.ok, true);
  return { text: res.text, json };
}

async function askError(
  c: ConnectedClient,
  args: Record<string, unknown>,
  code: string,
): Promise<{ text: string; err: ErrorJson }> {
  const res = await c.callJson('ask', args);
  assert.equal(res.isError, true, res.text);
  const err = res.json as ErrorJson;
  assert.equal(err.ok, false);
  assert.equal(err.error, code, res.text);
  return { text: res.text, err };
}

// ---------------------------------------------------------------------------
// Success paths
// ---------------------------------------------------------------------------

test('ask via codex-cli: shim answer with totalChars and meta, exact argv in SHIM_LOG after the status line, temp cwd removed, no account details', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log) });
  const { text, json } = await askOk(c, { provider: 'codex-cli', prompt: PROMPT });

  assert.equal(json.provider, 'codex-cli');
  assert.ok(json.text.startsWith('Shim codex answer'), json.text);
  assert.equal(json.text, CODEX_ANSWER);
  assert.equal(json.totalChars, json.text.length);
  assert.deepEqual(Object.keys(json), ['ok', 'provider', 'totalChars', 'text', 'meta'], 'no paging fields');

  assert.equal(json.meta.exitCode, 0);
  assert.equal(typeof json.meta.durationMs, 'number');
  assert.equal(json.meta.bin, join(SHIMS_DIR, 'codex'));
  assert.equal('model' in json.meta, false, 'no model was given');
  assert.equal('effort' in json.meta, false, 'no effort was given');
  const command = json.meta.command;
  assert.equal(typeof command, 'string');
  assert.ok((command as string).startsWith('codex exec --web-search live'), command as string);
  assert.ok((command as string).includes('<prompt>'), command as string);
  assert.ok((command as string).includes('-o <cwd>/last-message.md'), command as string);
  assert.ok(!(command as string).includes(PROMPT), 'meta.command must not carry the prompt');
  assert.ok(!(command as string).includes('Question:'), 'meta.command must not carry the preamble either');
  assert.ok((command as string).includes('--disable shell_tool --disable unified_exec -c approval_policy="never" -o <cwd>/last-message.md'), command as string);

  // Status first, then exactly the verified argv, then the shim's cwd line.
  const lines = logLines(log);
  assert.equal(lines.length, 3, lines.join('\n'));
  assert.equal(lines[0], 'codex login status');
  const match = CODEX_EXEC_LINE.exec(lines[1] ?? '');
  assert.ok(match, `codex exec line must match exactly; got ${lines[1]}`);
  const outDir = match[1] ?? '';
  assert.ok(basename(outDir).startsWith('sidequest-ask-'), `answer file must live in the temp cwd, got ${outDir}`);
  const cwd = loggedCwd(log);
  assert.equal(basename(cwd), basename(outDir), 'the shim ran inside the temp cwd');
  assert.equal(existsSync(cwd), false, `temp cwd ${cwd} must be removed after the call`);
  assert.equal(existsSync(outDir), false);

  assert.ok(!text.includes('@'), text);
  await waitFor(() => /\[sidequest-mcp\] ask codex: exit in \d+ ms/.test(c.stderr()), 'the runner log line');
  assert.ok(!c.stderr().includes('@'), c.stderr());
  assert.ok(!c.stderr().includes(PROMPT), 'the prompt must not be logged');

  // A second ask inside the health cache window spawns no second status check.
  await askOk(c, { provider: 'codex-cli', prompt: PROMPT });
  const again = logLines(log);
  assert.equal(again.length, 5, again.join('\n'));
  assert.equal(again.filter((line) => line === 'codex login status').length, 1);
  assert.equal(again.filter((line) => line.startsWith('codex exec ')).length, 2);
});

test('ask via gemini-cli: envelope response as text, envelope bookkeeping in meta, exact print-mode argv after the status line', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log) });
  const { text, json } = await askOk(c, { provider: 'gemini-cli', prompt: PROMPT });

  assert.equal(json.provider, 'gemini-cli');
  assert.ok(json.text.startsWith('Shim agy answer'), json.text);
  assert.equal(json.totalChars, json.text.length);

  assert.equal(json.meta.conversationId, 'shim-conv');
  assert.equal(json.meta.status, 'SUCCESS');
  assert.equal(json.meta.numTurns, 1);
  assert.equal(json.meta.durationSeconds, 0.2);
  assert.deepEqual(json.meta.usage, { input_tokens: 1, output_tokens: 1, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 2 });
  assert.equal(json.meta.deniedActions, undefined, 'no denied_actions key on a clean turn, so no bookkeeping');
  assert.equal(json.meta.deniedActionKinds, undefined);
  assert.equal(json.meta.exitCode, 0);
  assert.equal(json.meta.bin, join(SHIMS_DIR, 'agy'));
  assert.ok((json.meta.command as string).startsWith('agy -p <prompt> --output-format json'), json.meta.command as string);
  assert.ok(!(json.meta.command as string).includes(PROMPT));
  assert.ok(!(json.meta.command as string).includes('Question:'), 'meta.command must not carry the preamble either');
  assert.equal(json.meta.command, 'agy -p <prompt> --output-format json --print-timeout 1195s --disable-slash-commands');
  assert.ok(!text.includes('"response"'), 'the raw envelope must not be echoed');

  const lines = logLines(log);
  assert.equal(lines.length, 3, lines.join('\n'));
  assert.deepEqual(lines.slice(0, 2), ['agy login --status', AGY_P_LINE]);
  assert.equal(existsSync(loggedCwd(log)), false);

  assert.ok(!text.includes('@'), text);
  await waitFor(() => /\[sidequest-mcp\] ask agy: exit in \d+ ms/.test(c.stderr()), 'the runner log line');
  assert.ok(!c.stderr().includes(EMAIL), c.stderr());
});

test('model and effort pass through: before `--` for codex, at the tail for agy, echoed in meta; the schema rejects a bad effort and a flag-like model before any shim runs', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log) });

  const codex = await askOk(c, { provider: 'codex-cli', prompt: PROMPT, model: 'm1', effort: 'high' });
  assert.equal(codex.json.meta.model, 'm1');
  assert.equal(codex.json.meta.effort, 'high');
  const agy = await askOk(c, { provider: 'gemini-cli', prompt: PROMPT, model: 'm1', effort: 'high' });
  assert.equal(agy.json.meta.model, 'm1');
  assert.equal(agy.json.meta.effort, 'high');

  const lines = logLines(log);
  const codexLine = lines.find((line) => line.startsWith('codex exec '));
  assert.ok(codexLine?.endsWith(' -o ' + codexLine.split(' -o ')[1]), codexLine);
  assert.ok(codexLine?.endsWith(`/last-message.md --model m1 --effort high -- ${SENT_PROMPT}`), codexLine);
  assert.equal(
    lines.find((line) => line.startsWith('agy -p ')),
    `${AGY_P_LINE} --model m1 --effort high`,
  );

  const before = logLines(log).length;
  for (const bad of [{ effort: 'extreme' }, { model: '-x' }, { model: 'a b' }, { model: '' }, { prompt: '' }]) {
    const res = await c.client.callTool({ name: 'ask', arguments: { provider: 'codex-cli', prompt: PROMPT, ...bad } });
    assert.equal(res.isError, true, JSON.stringify(bad));
    const first = (res.content as Array<{ type: string; text?: string }>)[0];
    assert.ok(first?.text?.includes('Invalid arguments'), `${JSON.stringify(bad)}: ${first?.text}`);
  }
  assert.equal(logLines(log).length, before, 'no shim may run for an argument the schema rejects');
});

// ---------------------------------------------------------------------------
// Failure paths
// ---------------------------------------------------------------------------

test('ask with SHIM_MODE=not-logged-in: ProviderNotAvailable from the health gate naming the login command; only the status line is spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SHIM_MODE: 'not-logged-in' }) });
  const expected: string[] = [];
  for (const cli of CLI_CASES) {
    const { text, err } = await askError(c, { provider: cli.id, prompt: PROMPT }, 'ProviderNotAvailable');
    assert.ok(err.message.includes(`${cli.id} is not available`), err.message);
    assert.ok(err.message.includes('not logged in'), err.message);
    assert.equal(err.fix, `run \`${cli.login}\``);
    assert.ok(!text.includes('not signed in'), 'the CLI stderr text must not be echoed');
    expected.push(cli.statusLine);
    assert.deepEqual(logLines(log), expected, 'no exec / -p line may follow a failed gate');
  }
});

test('ask on a PATH without CLIs: ProviderNotAvailable naming the install and login commands', async (t) => {
  const c = await connectClient(t);
  const { err } = await askError(c, { provider: 'codex-cli', prompt: PROMPT }, 'ProviderNotAvailable');
  assert.ok(err.message.includes('codex not found on PATH'), err.message);
  assert.equal(err.fix, 'install with `brew install --cask codex`, then run `codex login`');
});

for (const cli of CLI_CASES) {
  test(`ask via ${cli.id} with SHIM_ASK_MODE=timeout and SIDEQUEST_ASK_TIMEOUT_MS=500: ProviderTimeout naming the key, both shim pids killed, cwd removed, stderr tail redacted`, async (t) => {
    const log = shimLogPath(t);
    const c = await connectClient(t, {
      env: shimEnv(log, { SHIM_ASK_MODE: 'timeout', SIDEQUEST_ASK_TIMEOUT_MS: '500' }),
    });

    const started = performance.now();
    const { text, err } = await askError(c, { provider: cli.id, prompt: PROMPT }, 'ProviderTimeout');
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5000, `the timeout must settle in seconds, took ${Math.round(elapsed)} ms`);

    assert.ok(err.message.startsWith(`${cli.bin} `), err.message);
    assert.ok(err.message.includes('did not finish within 500 ms'), err.message);
    assert.ok(err.message.includes('process group was killed'), err.message);
    assert.ok(err.fix.includes('SIDEQUEST_ASK_TIMEOUT_MS'), err.fix);
    assert.ok(err.fix.includes('500'), err.fix);

    const [execd, helper] = shimPids(log);
    await waitDead(execd, 2000);
    await waitDead(helper, 2000);
    assert.equal(existsSync(loggedCwd(log)), false, 'temp cwd must be removed after a timeout');

    // The agy shim prints the account line to stderr in this mode: it must arrive redacted, if at all.
    assert.ok(!text.includes(EMAIL), text);
    assert.ok(!text.includes('@'), text);
    if (cli.bin === 'agy') assert.ok(err.message.includes('<redacted>'), err.message);
    await waitFor(() => c.stderr().includes(`ask ${cli.bin}: timeout in`), 'the runner timeout log line');
    assert.ok(!c.stderr().includes(EMAIL), c.stderr());
  });
}

test('ask with SHIM_ASK_MODE=malformed: ProviderOutputError for the missing codex answer file and the non-JSON agy output, both fixes name brew upgrade --cask', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SHIM_ASK_MODE: 'malformed' }) });

  const codex = (await askError(c, { provider: 'codex-cli', prompt: PROMPT }, 'ProviderOutputError')).err;
  assert.ok(codex.message.includes('no answer file'), codex.message);
  assert.ok(codex.fix.includes('brew upgrade --cask codex'), codex.fix);
  assert.ok(codex.fix.includes('run `codex exec ...` yourself'), codex.fix);

  const agy = (await askError(c, { provider: 'gemini-cli', prompt: PROMPT }, 'ProviderOutputError')).err;
  assert.ok(agy.message.includes('no JSON envelope'), agy.message);
  assert.ok(agy.message.includes('this is not json'), agy.message);
  assert.ok(agy.fix.includes('brew upgrade --cask antigravity-cli'), agy.fix);
  assert.ok(agy.fix.includes('run `agy -p ...` yourself'), agy.fix);

  // Both runs happened (exit 0 with bad output), and both temp cwds are gone.
  const cwds = logLines(log).filter((line) => line.startsWith('cwd ')).map((line) => line.slice(4));
  assert.equal(cwds.length, 2);
  for (const cwd of cwds) assert.equal(existsSync(cwd), false, cwd);
});

test('ask via gemini-cli with SHIM_ASK_MODE=denied: an exit-0 SUCCESS envelope with an empty response and a denied action is a ProviderOutputError naming the denied kind, not the generic no-response text', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SHIM_ASK_MODE: 'denied' }) });

  const { text, err } = await askError(c, { provider: 'gemini-cli', prompt: PROMPT }, 'ProviderOutputError');
  assert.ok(err.message.includes('status SUCCESS'), err.message);
  assert.ok(err.message.includes('empty response after 1 tool action(s) were denied (command)'), err.message);
  assert.ok(err.message.includes('denied_actions head: [{"action":"command"'), err.message);
  assert.ok(!err.message.includes('no JSON envelope'), err.message);
  assert.ok(err.fix.includes('without running commands or editing files'), err.fix);
  assert.ok(err.fix.includes('run `agy -p ...` yourself'), err.fix);
  assert.ok(!text.includes('@'), text);

  // The run happened (exit 0 with an empty answer) and its temp cwd is gone.
  const cwds = logLines(log).filter((line) => line.startsWith('cwd ')).map((line) => line.slice(4));
  assert.equal(cwds.length, 1, cwds.join('\n'));
  assert.equal(existsSync(cwds[0] as string), false);
  await waitFor(() => c.stderr().includes('ask gemini-cli: ProviderOutputError'), 'the ask error log line');
  assert.ok(!c.stderr().includes(EMAIL), c.stderr());
});

test('ask via gemini-cli with SHIM_ASK_MODE=deadline: ProviderTemporaryError that says to make the same call again; the CLI ran once', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SHIM_ASK_MODE: 'deadline' }) });

  const { err } = await askError(c, { provider: 'gemini-cli', prompt: PROMPT }, 'ProviderTemporaryError');
  assert.ok(err.message.includes('context deadline exceeded (status DEADLINE_EXCEEDED, reason error)'), err.message);
  assert.ok(err.message.includes('not the ask time limit'), err.message);
  assert.ok(err.fix.includes('call ask again with the same arguments'), err.fix);
  assert.equal(logLines(log).filter((line) => line.startsWith('agy -p ')).length, 1, 'no automatic retry');
  await waitFor(() => c.stderr().includes('ask gemini-cli: ProviderTemporaryError'), 'the ask error log line');
});

test('ask via gemini-cli with SHIM_ASK_MODE=print-timeout: the recorded time-limit failure is a ProviderTimeout naming the key, not a temporary error', async (t) => {
  const c = await connectClient(t, { env: shimEnv(shimLogPath(t), { SHIM_ASK_MODE: 'print-timeout' }) });

  const { err } = await askError(c, { provider: 'gemini-cli', prompt: PROMPT }, 'ProviderTimeout');
  assert.ok(err.message.includes('print timeout after 4s'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_ASK_TIMEOUT_MS'), err.fix);
});

test('a client abort cancels a running ask: the call rejects, both shim pids die within 2 s, the runner logs aborted, the cwd is removed', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, {
    env: shimEnv(log, { SHIM_ASK_MODE: 'timeout', SIDEQUEST_ASK_TIMEOUT_MS: '20000' }),
  });

  const ac = new AbortController();
  const pending = c.callJson('ask', { provider: 'codex-cli', prompt: PROMPT }, { signal: ac.signal });
  pending.catch(() => undefined);

  // Abort after 200 ms, once the shim has started both sleeps (so there is something to kill).
  await Promise.all([sleep(200), waitFor(() => logLines(log).some((line) => line.startsWith('pids ')), 'the pids line', 5000)]);
  ac.abort();
  await assert.rejects(pending);

  const [execd, helper] = shimPids(log);
  await waitDead(execd, 2000);
  await waitDead(helper, 2000);
  await waitFor(() => /\[sidequest-mcp\] ask codex: aborted in \d+ ms/.test(c.stderr()), 'the runner aborted log line');
  const cwd = loggedCwd(log);
  await waitFor(() => !existsSync(cwd), `removal of ${cwd}`);
});

test('ask via an app provider: CapabilityNotSupported pointing at research_start, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log) });
  for (const id of APP_IDS) {
    const { err } = await askError(c, { provider: id, prompt: 'x' }, 'CapabilityNotSupported');
    assert.equal(err.message, `${id} supports research by handoff only`);
    assert.equal(err.fix, `call research_start with provider ${id}`);
  }
  assert.equal(existsSync(log), false, 'no shim may run for an app provider');
});

test('SIDEQUEST_ASK_TIMEOUT_MS="" is a ConfigError naming the key, raised before any shim runs', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SIDEQUEST_ASK_TIMEOUT_MS: '' }) });
  const { err } = await askError(c, { provider: 'codex-cli', prompt: PROMPT }, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_ASK_TIMEOUT_MS'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_ASK_TIMEOUT_MS'), err.fix);
  assert.equal(existsSync(log), false, 'the config is read before the health gate');
});

// ---------------------------------------------------------------------------
// Whole answers and capabilities
// ---------------------------------------------------------------------------

test('the whole answer comes back in one result whatever the output cap, for both CLIs, and each ask runs its CLI once', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log, { SIDEQUEST_OUTPUT_CAP: '40' }) });
  const { json } = await askOk(c, { provider: 'codex-cli', prompt: PROMPT });
  assert.equal(json.text, CODEX_ANSWER);
  assert.equal(json.totalChars, CODEX_ANSWER.length);
  const agy = (await askOk(c, { provider: 'gemini-cli', prompt: PROMPT })).json;
  assert.ok(agy.text.length > 40 && !agy.text.includes('[truncated:'), agy.text);

  // Longer than the default cap of 20000, and than any single pipe buffer.
  const long = `${'0123456789'.repeat(3000)} end`;
  const big = (await askOk(c, { provider: 'codex-cli', prompt: long })).json;
  assert.ok(big.text.includes(long), 'the 30 000-character echo is complete');
  assert.ok(big.text.endsWith('Source: https://example.com/shim'), big.text.slice(-80));
  assert.equal(big.totalChars, big.text.length);
  assert.equal(logLines(log).filter((line) => line.startsWith('codex exec ')).length, 2, 'one run per ask');
});

test('an offset (the paging argument up to 0.1.2) is refused with the reason before any shim runs; so is a misspelt argument', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(log) });
  for (const [extra, needles] of [
    [{ offset: 20000 }, ['offset', 'nothing was run', 'whole answer']],
    [{ offset: 0 }, ['offset', 'nothing was run']],
    [{ modle: 'm' }, ['modle', 'nothing was run']],
  ] as const) {
    const res = await c.client.callTool({ name: 'ask', arguments: { provider: 'codex-cli', prompt: PROMPT, ...extra } });
    const text = JSON.stringify(res.content);
    assert.equal(res.isError, true, text);
    for (const needle of needles) assert.ok(text.includes(needle), `${needle}: ${text}`);
  }
  assert.equal(existsSync(log), false, 'neither the status check nor the question ran');
});

test('list_providers with the shims: capabilities are ["ask"] for the CLI providers and ["research"] for the apps', async (t) => {
  const c = await connectClient(t, { env: shimEnv(undefined) });
  const res = await c.callJson('list_providers', {});
  assert.equal(res.isError, false, res.text);
  const rows = (res.json as { providers: ProviderRow[] }).providers;
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.deepEqual(row.capabilities, row.auth === 'subscription-cli' ? ['ask'] : ['research'], row.id);
  }
});
