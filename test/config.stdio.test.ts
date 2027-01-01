import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withPreamble } from '../src/providers/ask-preamble.ts';
import { providerIds } from '../src/providers/index.ts';
import {
  NO_CLIPBOARD_PATH,
  SHIMS_DIR,
  clipboardShimPath,
  connectClient,
  shimPath,
  type ConnectedClient,
} from './helpers/client.ts';

/**
 * The config file end to end over stdio through the official SDK client
 * against the built server (S04 T02). Every test connects its own server
 * process; the config file is written under the server's HOME AFTER
 * `connectClient` returns and BEFORE the first tool call, which doubles as
 * the proof that the file is read lazily at the first call (the S01
 * startup-side-effects test in test/server.stdio.test.ts stays untouched).
 *
 * What is proven here, through the tools only:
 *   a. a file key (`outputCap`) changes behaviour and `list_providers` reports the file;
 *   b. `binPaths` from the file, and the env override beating it;
 *   c. an invalid file value is a `ConfigError` at the first tool call, naming
 *      the path and the key, with nothing spawned and nothing created;
 *   d. malformed JSON, unknown keys, a bad `SIDEQUEST_CONFIG` and the explicit
 *      path beating the default one;
 *   e. `enabledProviders`: disabled rows, no health spawn for them, `ask` and
 *      `research_start` rejected with `ProviderNotAvailable`;
 *   f. a job started before its provider was disabled stays readable and importable;
 *   g. `SIDEQUEST_ENABLED_PROVIDERS` alone and over the file;
 *   h. `providers.<id>.defaultModel` / `defaultEffort` reach the CLI argv and
 *      `meta`, the call's own values and the env override win;
 *   i. no file: every row enabled, `config.loaded` false, nothing created.
 *
 * CLIPBOARD HAZARD (L009): `research_start` copies the prompt through `pbcopy`
 * on the server's PATH, and the real `/usr/bin/pbcopy` would overwrite the
 * developer's clipboard. Every case that may call `research_start` runs on
 * `clipboardShimPath()` or `NO_CLIPBOARD_PATH`; ask-only and
 * list_providers-only cases use `shimPath()`.
 */

assert.ok(!NO_CLIPBOARD_PATH.split(':').includes('/usr/bin'), 'NO_CLIPBOARD_PATH must never contain /usr/bin');
assert.ok(!clipboardShimPath().split(':').includes('/usr/bin'), 'clipboardShimPath() must never contain /usr/bin');

const PROMPT = 'What is new?';
/** The prompt element the shims receive: the server preamble, the label, then the caller's text (D047). */
const SENT_PROMPT = withPreamble(PROMPT);
const CODEX_ANSWER = `Shim codex answer: ${SENT_PROMPT}\nSource: https://example.com/shim`;
const AGY_P_LINE = `agy -p ${SENT_PROMPT} --output-format json --print-timeout 595s --disable-slash-commands`;
const EMAIL = 'shim@example.com';
const CONFIG_REL = join('.config', 'sidequest-mcp', 'config.json');
const STATE_DIR_NAME = 'sidequest-mcp';
const UNKNOWN_JOB = 'j_0000000000000000';
const ALL_IDS: readonly string[] = [...providerIds];
const DISABLED_PREFIX = 'disabled (enabledProviders)';
const BRIEF = 'Compare two note-taking apps.';
const REPORT = '# Report\nimported after the provider was disabled\n';

interface ProviderRow {
  id: string;
  displayName: string;
  auth: string;
  capabilities: unknown[];
  enabled: boolean;
  ok: boolean;
  line: string;
  resolvedPath?: string;
}

interface ListProvidersJson {
  ok: true;
  config: { path: string | null; loaded: boolean };
  providers: ProviderRow[];
}

interface ErrorJson {
  ok: false;
  error: string;
  message: string;
  fix: string;
}

interface AskOkJson {
  ok: true;
  provider: string;
  text: string;
  truncated: boolean;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  meta: Record<string, unknown>;
}

interface StartJson {
  ok: true;
  provider: string;
  jobId: string;
  status: string;
  prompt: string;
  appUrl: string;
  createdAt: string;
  meta: Record<string, unknown>;
}

interface StatusJson {
  ok: true;
  provider: string;
  jobId: string;
  status: string;
  reportChars?: number;
}

interface ResultJson extends StatusJson {
  text?: string;
  truncated?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A scratch directory (shared HOME of two processes, or an explicit config file), removed with the test. */
function scratchDir(t: TestContext, prefix = 'sidequest-configtest-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A scratch path for the shim log, removed with the test. */
function shimLogPath(t: TestContext): string {
  return join(scratchDir(t, 'sidequest-configlog-'), 'shim.log');
}

/** The default config path below a HOME. */
function configPath(home: string): string {
  return join(home, CONFIG_REL);
}

/**
 * Write the config file at the default path below `home`: an object is
 * serialised, a string is written as-is (malformed JSON). Call it after
 * `connectClient` and before the first tool call.
 */
function writeConfigFile(home: string, value: unknown): string {
  const path = configPath(home);
  mkdirSync(join(home, '.config', 'sidequest-mcp'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return path;
}

/** Shim environment for a server: shims first on `path`, status healthy, optional log. */
function shimEnv(path: string, log?: string, overrides: Record<string, string> = {}): Record<string, string> {
  return { PATH: path, SHIM_MODE: 'ok', ...(log === undefined ? {} : { SHIM_LOG: log }), ...overrides };
}

/** SHIM_LOG lines sorted (as in test/server.stdio.test.ts); [] when no shim ran. */
function logLines(log: string): string[] {
  return logEntries(log).sort();
}

/** SHIM_LOG lines in append order; [] when no shim ran. */
function logEntries(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line.length > 0) : [];
}

function row(json: ListProvidersJson, id: string): ProviderRow {
  const found = json.providers.find((p) => p.id === id);
  assert.ok(found, `${id} missing from ${JSON.stringify(json)}`);
  return found;
}

/** Poll until `check` holds; fail after `ms`. stderr arrives on its own pipe, so never assume ordering with stdout. */
async function waitFor(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A tool call whose result text may never carry an account detail. */
async function call(c: ConnectedClient, name: string, args: Record<string, unknown>) {
  const res = await c.callJson(name, args);
  assert.ok(!res.text.includes('@'), `${name}: no account details in a tool result: ${res.text}`);
  return res;
}

/** Call list_providers and check the envelope: ok, no isError, ids in registry order. */
async function listOk(c: ConnectedClient): Promise<{ text: string; json: ListProvidersJson }> {
  const res = await call(c, 'list_providers', {});
  assert.equal(res.isError, false, res.text);
  const json = res.json as ListProvidersJson;
  assert.equal(json.ok, true);
  assert.deepEqual(
    json.providers.map((p) => p.id),
    ALL_IDS,
  );
  return { text: res.text, json };
}

async function askOk(c: ConnectedClient, args: Record<string, unknown>): Promise<{ text: string; json: AskOkJson }> {
  const res = await call(c, 'ask', args);
  assert.equal(res.isError, false, res.text);
  const json = res.json as AskOkJson;
  assert.equal(json.ok, true);
  return { text: res.text, json };
}

async function expectError(
  c: ConnectedClient,
  name: string,
  args: Record<string, unknown>,
  code: string,
): Promise<{ text: string; err: ErrorJson }> {
  const res = await call(c, name, args);
  assert.equal(res.isError, true, `${name} must be an error result: ${res.text}`);
  const err = res.json as ErrorJson;
  assert.equal(err.ok, false);
  assert.equal(err.error, code, res.text);
  assert.ok(err.fix.length > 0, `${name} must name a fix: ${res.text}`);
  return { text: res.text, err };
}

/** The server stderr never carries an account detail; wait for a health line first when a shim ran. */
async function assertStderrClean(c: ConnectedClient, shimRan: boolean): Promise<void> {
  if (shimRan) await waitFor(() => /\[sidequest-mcp\] health (codex|agy): /.test(c.stderr()), 'a health log line');
  const err = c.stderr();
  assert.ok(!err.includes(EMAIL), err);
  assert.ok(!err.includes('@'), err);
}

/** The disabled row: not health-checked, fixed line naming the id, the file and the env key. */
function assertDisabled(r: ProviderRow, path: string): void {
  assert.equal(r.enabled, false, `${r.id} enabled`);
  assert.equal(r.ok, false, `${r.id} ok`);
  assert.ok(r.line.startsWith(DISABLED_PREFIX), `${r.id}: ${r.line}`);
  assert.ok(r.line.includes(`add ${r.id} to enabledProviders`), r.line);
  assert.ok(r.line.includes(path), `${r.id} line must name the config path: ${r.line}`);
  assert.ok(r.line.includes('SIDEQUEST_ENABLED_PROVIDERS'), r.line);
  assert.equal('resolvedPath' in r, false, `${r.id}: a disabled provider is not resolved`);
}

/** The paging of the codex shim answer at a cap of 40, exactly as the SIDEQUEST_OUTPUT_CAP=40 case in test/ask.stdio.test.ts: first page pinned, then every page followed to nextOffset null. */
async function assertPagedAt40(c: ConnectedClient): Promise<void> {
  const first = (await askOk(c, { provider: 'codex-cli', prompt: PROMPT })).json;
  assert.equal(first.truncated, true);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 40);
  assert.equal(first.totalChars, CODEX_ANSWER.length);
  assert.ok(
    first.text.includes(`[truncated: showing characters 0–40 of ${CODEX_ANSWER.length}; call again with offset=40 to continue]`),
    first.text,
  );
  const [firstWindow] = first.text.split('\n[truncated:');
  assert.equal(firstWindow?.length, 40);

  const pages = Math.ceil(CODEX_ANSWER.length / 40);
  let text = firstWindow ?? '';
  let next: number | null = first.nextOffset;
  let count = 1;
  while (next !== null) {
    const page: AskOkJson = (await askOk(c, { provider: 'codex-cli', prompt: PROMPT, offset: next })).json;
    count += 1;
    assert.equal(page.offset, next);
    assert.equal(page.totalChars, first.totalChars);
    assert.equal(page.truncated, count < pages, `page ${count} of ${pages}`);
    text += page.text.split('\n[truncated:')[0] ?? '';
    next = page.nextOffset;
  }
  assert.equal(count, pages);
  assert.equal(text, CODEX_ANSWER);
}

// ---------------------------------------------------------------------------
// a. a file key changes behaviour; list_providers reports the file
// ---------------------------------------------------------------------------

test('a. file { outputCap: 40 }: ask codex-cli pages at 40 like SIDEQUEST_OUTPUT_CAP=40; list_providers reports config.path, loaded true and every row enabled', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
  const path = writeConfigFile(c.tmpHome, { outputCap: 40 });

  await assertPagedAt40(c);

  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path, loaded: true });
  for (const p of json.providers) assert.equal(p.enabled, true, `${p.id} enabled`);
  assert.equal(row(json, 'codex-cli').line, 'ready');
  assert.equal(row(json, 'gemini-cli').line, 'ready');
  assert.equal(row(json, 'chatgpt-app').line, 'ready (handoff)');

  // One status check per CLI, one codex run per page (paging re-asks; the shim echoes the preamble, so there are many), nothing else.
  const lines = logEntries(log);
  assert.equal(lines.filter((line) => line === 'codex login status').length, 1, lines.join('\n'));
  assert.equal(lines.filter((line) => line === 'agy login --status').length, 1, lines.join('\n'));
  assert.equal(lines.filter((line) => line.startsWith('codex exec ')).length, Math.ceil(CODEX_ANSWER.length / 40), lines.join('\n'));
  await assertStderrClean(c, true);
});

// ---------------------------------------------------------------------------
// b. binPaths from the file; SIDEQUEST_CODEX_BIN beats it
// ---------------------------------------------------------------------------

test('b. file binPaths.codex at a missing file: codex row not ok, line names the configured path and SIDEQUEST_CODEX_BIN, no resolvedPath; agy from PATH is ready', async (t) => {
  const c = await connectClient(t, { env: shimEnv(shimPath()) });
  const missing = join(c.tmpHome, 'missing-codex');
  const path = writeConfigFile(c.tmpHome, { binPaths: { codex: missing } });

  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path, loaded: true });
  const codex = row(json, 'codex-cli');
  assert.equal(codex.enabled, true);
  assert.equal(codex.ok, false);
  assert.ok(codex.line.includes('configured codex path'), codex.line);
  assert.ok(codex.line.includes(missing), codex.line);
  assert.ok(codex.line.includes('SIDEQUEST_CODEX_BIN'), codex.line);
  assert.equal('resolvedPath' in codex, false, 'a configured path that is not executable is never resolved');

  const agy = row(json, 'gemini-cli');
  assert.equal(agy.ok, true);
  assert.equal(agy.line, 'ready');
  assert.equal(agy.resolvedPath, join(SHIMS_DIR, 'agy'));
  await assertStderrClean(c, true);
});

test('b. the same file plus SIDEQUEST_CODEX_BIN at the shim: env beats file, codex row ready with the shim as resolvedPath', async (t) => {
  const c = await connectClient(t, { env: shimEnv(shimPath(), undefined, { SIDEQUEST_CODEX_BIN: join(SHIMS_DIR, 'codex') }) });
  writeConfigFile(c.tmpHome, { binPaths: { codex: join(c.tmpHome, 'missing-codex') } });

  const { json } = await listOk(c);
  assert.equal(json.config.loaded, true);
  const codex = row(json, 'codex-cli');
  assert.equal(codex.enabled, true);
  assert.equal(codex.ok, true);
  assert.equal(codex.line, 'ready');
  assert.equal(codex.resolvedPath, join(SHIMS_DIR, 'codex'));
  assert.equal(row(json, 'gemini-cli').line, 'ready');
  await assertStderrClean(c, true);
});

// ---------------------------------------------------------------------------
// c. an invalid file value fails at the first tool call, naming path and key
// ---------------------------------------------------------------------------

test('c. file { outputCap: "abc" }: six tools listed; list_providers, ask and research_status answer the same ConfigError naming the path and outputCap; nothing spawned, nothing created but the file', async (t) => {
  const log = shimLogPath(t);
  // clipboardShimPath: a research_* tool is called here, so /usr/bin stays off PATH (L009).
  const c = await connectClient(t, { env: shimEnv(clipboardShimPath(), log) });
  const path = writeConfigFile(c.tmpHome, { outputCap: 'abc' });

  const { tools } = await c.client.listTools();
  assert.equal(tools.length, 6);

  const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.ok(err.message.includes(path), err.message);
  assert.ok(err.message.includes('outputCap'), err.message);
  assert.ok(err.fix.includes('outputCap'), err.fix);
  assert.ok(err.fix.includes(path), err.fix);
  assert.equal(existsSync(log), false, 'no status process may be spawned when the config file is invalid');

  const ask = await expectError(c, 'ask', { provider: 'codex-cli', prompt: PROMPT }, 'ConfigError');
  assert.deepEqual(ask.err, err, 'ask reports the same ConfigError');
  const status = await expectError(c, 'research_status', { jobId: UNKNOWN_JOB }, 'ConfigError');
  assert.deepEqual(status.err, err, 'research_status reports the same ConfigError (before the store is touched)');

  // Per call, not fatal: a throwing loadConfig is not cached, so the second call reports it again.
  const second = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.deepEqual(second.err, err);

  assert.equal(existsSync(log), false, 'still nothing spawned after four failed calls');
  assert.deepEqual(readdirSync(c.tmpHome), ['.config'], 'nothing but the config file may exist under HOME');
  await assertStderrClean(c, false);
});

// ---------------------------------------------------------------------------
// d. malformed JSON, unknown keys, SIDEQUEST_CONFIG
// ---------------------------------------------------------------------------

const FILE_ERRORS: ReadonlyArray<{ label: string; file: string; needles: (path: string) => string[] }> = [
  { label: 'malformed JSON ({ "outputCap": )', file: '{ "outputCap": ', needles: (path) => [path, 'JSON'] },
  { label: 'unknown key outputcap', file: JSON.stringify({ outputcap: 5 }), needles: (path) => [path, 'outputcap'] },
  {
    label: 'unknown key providers.codex-cli.model',
    file: JSON.stringify({ providers: { 'codex-cli': { model: 'x' } } }),
    needles: (path) => [path, 'model'],
  },
];

for (const entry of FILE_ERRORS) {
  test(`d. ${entry.label}: ConfigError naming the path and the key at the first tool call, nothing spawned`, async (t) => {
    const log = shimLogPath(t);
    const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
    const path = writeConfigFile(c.tmpHome, entry.file);

    const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
    for (const needle of entry.needles(path)) {
      assert.ok(err.message.includes(needle), `${entry.label}: message must name ${JSON.stringify(needle)}: ${err.message}`);
    }
    assert.ok(err.fix.includes(path), `${entry.label}: fix must name the file: ${err.fix}`);
    const ask = await expectError(c, 'ask', { provider: 'codex-cli', prompt: PROMPT }, 'ConfigError');
    assert.deepEqual(ask.err, err);
    assert.equal(existsSync(log), false, 'nothing spawned for an invalid file');
    await assertStderrClean(c, false);
  });
}

test('d. SIDEQUEST_CONFIG relative: ConfigError naming SIDEQUEST_CONFIG and the value, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log, { SIDEQUEST_CONFIG: 'relative/config.json' }) });

  const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_CONFIG'), err.message);
  assert.ok(err.message.includes('relative/config.json'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_CONFIG'), err.fix);
  assert.equal(existsSync(log), false);
  assert.deepEqual(readdirSync(c.tmpHome), []);
  await assertStderrClean(c, false);
});

test('d. SIDEQUEST_CONFIG at an absent file: ConfigError naming SIDEQUEST_CONFIG and the path, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const scratch = scratchDir(t);
  const absent = join(scratch, 'nope.json');
  const c = await connectClient(t, {
    env: shimEnv(shimPath(), log, { HOME: scratch, XDG_STATE_HOME: scratch, SIDEQUEST_CONFIG: absent }),
  });
  // The default-path file exists and is valid; it must not be read when SIDEQUEST_CONFIG is set.
  writeConfigFile(scratch, { outputCap: 10 });

  const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_CONFIG'), err.message);
  assert.ok(err.message.includes(absent), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_CONFIG'), err.fix);
  assert.equal(existsSync(log), false);
  await assertStderrClean(c, false);
});

test('d. SIDEQUEST_CONFIG beats the default path: alt.json { outputCap: 40 } wins over config.json { outputCap: 10 }; config.path is alt.json and ask pages at 40', async (t) => {
  const scratch = scratchDir(t);
  const alt = join(scratch, 'alt.json');
  const c = await connectClient(t, {
    env: shimEnv(shimPath(), undefined, { HOME: scratch, XDG_STATE_HOME: scratch, SIDEQUEST_CONFIG: alt }),
  });
  writeFileSync(alt, JSON.stringify({ outputCap: 40 }));
  writeConfigFile(scratch, { outputCap: 10 });

  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path: alt, loaded: true });
  await assertPagedAt40(c);
  await assertStderrClean(c, true);
});

// ---------------------------------------------------------------------------
// e. enabledProviders in the file
// ---------------------------------------------------------------------------

test('e. file enabledProviders [gemini-cli, chatgpt-app]: three rows disabled without a health spawn, ask codex-cli and research_start claude-app are ProviderNotAvailable, research_start chatgpt-app works', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(clipboardShimPath(), log) });
  const path = writeConfigFile(c.tmpHome, { enabledProviders: ['gemini-cli', 'chatgpt-app'] });

  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path, loaded: true });
  for (const id of ['codex-cli', 'gemini-app', 'claude-app']) assertDisabled(row(json, id), path);
  const agy = row(json, 'gemini-cli');
  assert.equal(agy.enabled, true);
  assert.equal(agy.ok, true);
  assert.equal(agy.line, 'ready');
  assert.equal(agy.resolvedPath, join(SHIMS_DIR, 'agy'));
  const chatgpt = row(json, 'chatgpt-app');
  assert.equal(chatgpt.enabled, true);
  assert.equal(chatgpt.ok, true);
  assert.equal(chatgpt.line, 'ready (handoff)');
  // The id, displayName, auth and capabilities of a disabled row are still the module's own.
  assert.deepEqual(row(json, 'codex-cli').capabilities, ['ask']);
  assert.equal(row(json, 'codex-cli').auth, 'subscription-cli');
  assert.ok(row(json, 'codex-cli').displayName.length > 0);

  // Only the enabled CLI was status-checked: no `codex login status` anywhere.
  assert.deepEqual(logLines(log), ['agy login --status']);

  const ask = await expectError(c, 'ask', { provider: 'codex-cli', prompt: PROMPT }, 'ProviderNotAvailable');
  assert.ok(ask.err.message.includes('disabled'), ask.err.message);
  assert.ok(ask.err.message.includes('codex-cli'), ask.err.message);
  assert.ok(ask.err.fix.includes('enabledProviders'), ask.err.fix);
  assert.ok(ask.err.fix.includes('SIDEQUEST_ENABLED_PROVIDERS'), ask.err.fix);
  assert.ok(ask.err.fix.includes(path), ask.err.fix);
  assert.deepEqual(logLines(log), ['agy login --status'], 'a disabled ask spawns nothing, not even the status check');

  const start = await expectError(c, 'research_start', { provider: 'claude-app', brief: BRIEF }, 'ProviderNotAvailable');
  assert.ok(start.err.message.includes('disabled'), start.err.message);
  assert.ok(start.err.message.includes('claude-app'), start.err.message);
  assert.ok(start.err.fix.includes('enabledProviders'), start.err.fix);
  assert.equal(existsSync(join(c.tmpHome, STATE_DIR_NAME)), false, 'a disabled research_start creates no job store');
  await waitFor(() => c.stderr().includes('research_start claude-app: ProviderNotAvailable'), 'the research_start log line');

  const res = await call(c, 'research_start', { provider: 'chatgpt-app', brief: BRIEF });
  assert.equal(res.isError, false, res.text);
  const started = res.json as StartJson;
  assert.equal(started.ok, true);
  assert.equal(started.provider, 'chatgpt-app');
  assert.equal(started.status, 'awaiting-user');
  assert.equal(existsSync(join(c.tmpHome, STATE_DIR_NAME, 'jobs', started.jobId)), true);
  await assertStderrClean(c, true);
});

// ---------------------------------------------------------------------------
// f. a job survives its provider being disabled
// ---------------------------------------------------------------------------

test('f. two processes over one XDG_STATE_HOME: a gemini-app job started by process A stays readable and importable in process B after a file disables gemini-app, while research_start gemini-app is ProviderNotAvailable', async (t) => {
  const shared = scratchDir(t);
  const sharedEnv = { HOME: shared, XDG_STATE_HOME: shared, PATH: NO_CLIPBOARD_PATH };

  const a = await connectClient(t, { env: sharedEnv });
  const first = await listOk(a);
  assert.equal(first.json.config.loaded, false, 'process A has no config file');
  assert.equal(row(first.json, 'gemini-app').enabled, true);
  const startRes = await call(a, 'research_start', { provider: 'gemini-app', brief: BRIEF });
  assert.equal(startRes.isError, false, startRes.text);
  const start = startRes.json as StartJson;
  assert.equal(start.status, 'awaiting-user');
  assert.equal(start.meta.jobDir, join(shared, STATE_DIR_NAME, 'jobs', start.jobId));
  await a.client.close();

  const path = writeConfigFile(shared, { enabledProviders: ['chatgpt-app', 'claude-app'] });
  const b = await connectClient(t, { env: sharedEnv });

  const list = await listOk(b);
  assert.deepEqual(list.json.config, { path, loaded: true });
  assertDisabled(row(list.json, 'gemini-app'), path);

  const statusRes = await call(b, 'research_status', { jobId: start.jobId });
  assert.equal(statusRes.isError, false, statusRes.text);
  const status = statusRes.json as StatusJson;
  assert.equal(status.provider, 'gemini-app');
  assert.equal(status.status, 'awaiting-user');

  const importRes = await call(b, 'research_import', { jobId: start.jobId, text: REPORT });
  assert.equal(importRes.isError, false, importRes.text);
  const imported = importRes.json as StatusJson;
  assert.equal(imported.provider, 'gemini-app');
  assert.equal(imported.status, 'done');
  assert.equal(imported.reportChars, REPORT.length);

  const resultRes = await call(b, 'research_result', { jobId: start.jobId });
  assert.equal(resultRes.isError, false, resultRes.text);
  const result = resultRes.json as ResultJson;
  assert.equal(result.provider, 'gemini-app');
  assert.equal(result.status, 'done');
  assert.equal(result.text, REPORT);
  assert.equal(result.truncated, false);

  const rejected = await expectError(b, 'research_start', { provider: 'gemini-app', brief: BRIEF }, 'ProviderNotAvailable');
  assert.ok(rejected.err.message.includes('disabled'), rejected.err.message);
  assert.ok(rejected.err.fix.includes(path), rejected.err.fix);
  assert.deepEqual(readdirSync(join(shared, STATE_DIR_NAME, 'jobs')), [start.jobId], 'no second job was created');
  await assertStderrClean(a, false);
  await assertStderrClean(b, false);
});

// ---------------------------------------------------------------------------
// g. SIDEQUEST_ENABLED_PROVIDERS
// ---------------------------------------------------------------------------

test('g. SIDEQUEST_ENABLED_PROVIDERS=codex-cli and no file: only codex-cli enabled (and status-checked), the other four disabled with a line naming SIDEQUEST_ENABLED_PROVIDERS', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log, { SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli' }) });

  const { json } = await listOk(c);
  const defaultPath = configPath(c.tmpHome);
  assert.deepEqual(json.config, { path: defaultPath, loaded: false });
  const codex = row(json, 'codex-cli');
  assert.equal(codex.enabled, true);
  assert.equal(codex.ok, true);
  assert.equal(codex.line, 'ready');
  assert.equal(codex.resolvedPath, join(SHIMS_DIR, 'codex'));
  for (const id of ALL_IDS.filter((candidate) => candidate !== 'codex-cli')) {
    // No file was read, so the line names the path where one would be looked for.
    assertDisabled(row(json, id), defaultPath);
  }
  assert.deepEqual(logLines(log), ['codex login status'], 'no agy status check for a disabled gemini-cli');

  const ask = await expectError(c, 'ask', { provider: 'gemini-cli', prompt: PROMPT }, 'ProviderNotAvailable');
  assert.ok(ask.err.message.includes('disabled'), ask.err.message);
  assert.ok(ask.err.fix.includes('SIDEQUEST_ENABLED_PROVIDERS'), ask.err.fix);
  assert.deepEqual(logLines(log), ['codex login status']);
  assert.deepEqual(readdirSync(c.tmpHome), [], 'nothing created under HOME');
  await assertStderrClean(c, true);
});

test('g. SIDEQUEST_ENABLED_PROVIDERS=nope: ConfigError naming the key and listing the five ids, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log, { SIDEQUEST_ENABLED_PROVIDERS: 'nope' }) });

  const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_ENABLED_PROVIDERS'), err.message);
  assert.ok(err.message.includes('nope'), err.message);
  for (const id of ALL_IDS) assert.ok(err.message.includes(id), `message must list ${id}: ${err.message}`);
  assert.ok(err.fix.includes('SIDEQUEST_ENABLED_PROVIDERS'), err.fix);
  assert.equal(existsSync(log), false);
  await assertStderrClean(c, false);
});

test('g. SIDEQUEST_ENABLED_PROVIDERS=codex-cli beats a file enabling all five: only codex-cli enabled, config.loaded true', async (t) => {
  const c = await connectClient(t, { env: shimEnv(shimPath(), undefined, { SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli' }) });
  const path = writeConfigFile(c.tmpHome, { enabledProviders: [...ALL_IDS] });

  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path, loaded: true });
  assert.deepEqual(
    json.providers.map((p) => [p.id, p.enabled]),
    ALL_IDS.map((id) => [id, id === 'codex-cli']),
  );
  for (const id of ALL_IDS.filter((candidate) => candidate !== 'codex-cli')) assertDisabled(row(json, id), path);
  await assertStderrClean(c, true);
});

// ---------------------------------------------------------------------------
// h. providers.<id>.defaultModel / defaultEffort
// ---------------------------------------------------------------------------

const CODEX_EXEC_PREFIX =
  /^codex exec --web-search live --sandbox read-only --ephemeral --skip-git-repo-check --json --disable shell_tool --disable unified_exec -c approval_policy="never" -o \S+\/last-message\.md/;

test('h. file codex-cli defaultModel gpt-5.2-codex + defaultEffort high: the codex argv carries --model and --effort before --, meta echoes them; the call\'s own model wins over the file', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
  writeConfigFile(c.tmpHome, { providers: { 'codex-cli': { defaultModel: 'gpt-5.2-codex', defaultEffort: 'high' } } });

  const first = (await askOk(c, { provider: 'codex-cli', prompt: PROMPT })).json;
  assert.equal(first.text, CODEX_ANSWER);
  assert.equal(first.meta.model, 'gpt-5.2-codex');
  assert.equal(first.meta.effort, 'high');
  assert.ok((first.meta.command as string).includes('--model gpt-5.2-codex --effort high -- <prompt>'), first.meta.command as string);

  const second = (await askOk(c, { provider: 'codex-cli', prompt: PROMPT, model: 'o3' })).json;
  assert.equal(second.meta.model, 'o3');
  assert.equal(second.meta.effort, 'high', 'the file effort still applies when only model is given');

  const execLines = logEntries(log).filter((line) => line.startsWith('codex exec '));
  assert.equal(execLines.length, 2, logEntries(log).join('\n'));
  for (const line of execLines) assert.match(line, CODEX_EXEC_PREFIX);
  assert.ok(execLines[0]?.includes(' --model gpt-5.2-codex --effort high -- '), execLines[0]);
  assert.ok(execLines[0]?.endsWith(`/last-message.md --model gpt-5.2-codex --effort high -- ${SENT_PROMPT}`), execLines[0]);
  assert.ok(execLines[1]?.includes(' --model o3 --effort high -- '), execLines[1]);
  assert.ok(execLines[1]?.endsWith(`/last-message.md --model o3 --effort high -- ${SENT_PROMPT}`), execLines[1]);
  await assertStderrClean(c, true);
});

test('h. SIDEQUEST_CODEX_CLI_EFFORT=low beats the file defaultEffort high; the file defaultModel still applies', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log, { SIDEQUEST_CODEX_CLI_EFFORT: 'low' }) });
  writeConfigFile(c.tmpHome, { providers: { 'codex-cli': { defaultModel: 'gpt-5.2-codex', defaultEffort: 'high' } } });

  const { json } = await askOk(c, { provider: 'codex-cli', prompt: PROMPT });
  assert.equal(json.meta.model, 'gpt-5.2-codex');
  assert.equal(json.meta.effort, 'low');
  const execLine = logEntries(log).find((line) => line.startsWith('codex exec '));
  assert.ok(execLine, logEntries(log).join('\n'));
  assert.ok(execLine.endsWith(`/last-message.md --model gpt-5.2-codex --effort low -- ${SENT_PROMPT}`), execLine);
  assert.ok(!execLine.includes('--effort high'), execLine);
  await assertStderrClean(c, true);
});

test('h. file gemini-cli defaultModel gemini-3-pro: the agy argv ends with --disable-slash-commands --model gemini-3-pro, meta.model set, no effort', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
  writeConfigFile(c.tmpHome, { providers: { 'gemini-cli': { defaultModel: 'gemini-3-pro' } } });

  const { json } = await askOk(c, { provider: 'gemini-cli', prompt: PROMPT });
  assert.equal(json.meta.model, 'gemini-3-pro');
  assert.equal('effort' in json.meta, false, 'no effort configured, none passed');
  const agyLine = logEntries(log).find((line) => line.startsWith('agy -p '));
  assert.equal(agyLine, `${AGY_P_LINE} --model gemini-3-pro`);
  assert.ok(agyLine?.endsWith('--disable-slash-commands --model gemini-3-pro'), agyLine);

  // The codex defaults are untouched by a gemini-cli entry.
  const codex = (await askOk(c, { provider: 'codex-cli', prompt: PROMPT })).json;
  assert.equal('model' in codex.meta, false);
  assert.equal('effort' in codex.meta, false);
  await assertStderrClean(c, true);
});

test('h. file defaultModel "-x": ConfigError naming providers.codex-cli.defaultModel and the path, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
  const path = writeConfigFile(c.tmpHome, { providers: { 'codex-cli': { defaultModel: '-x' } } });

  const { err } = await expectError(c, 'ask', { provider: 'codex-cli', prompt: PROMPT }, 'ConfigError');
  assert.ok(err.message.includes('providers.codex-cli.defaultModel'), err.message);
  assert.ok(err.message.includes(path), err.message);
  assert.ok(err.fix.includes('providers.codex-cli.defaultModel'), err.fix);
  assert.equal(existsSync(log), false, 'a flag-like default model never reaches a CLI');
  await assertStderrClean(c, false);
});

test('h. file providers.nope: ConfigError listing the five ids, nothing spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: shimEnv(shimPath(), log) });
  const path = writeConfigFile(c.tmpHome, { providers: { nope: {} } });

  const { err } = await expectError(c, 'list_providers', {}, 'ConfigError');
  assert.ok(err.message.includes(path), err.message);
  assert.ok(err.message.includes('providers.nope'), err.message);
  for (const id of ALL_IDS) assert.ok(err.message.includes(id), `message must list ${id}: ${err.message}`);
  assert.equal(existsSync(log), false);
  await assertStderrClean(c, false);
});

// ---------------------------------------------------------------------------
// i. no file at all
// ---------------------------------------------------------------------------

test('i. no file: every row enabled, config reports the default path with loaded false, nothing created under HOME', async (t) => {
  const c = await connectClient(t);
  const { json } = await listOk(c);
  assert.deepEqual(json.config, { path: configPath(c.tmpHome), loaded: false });
  for (const p of json.providers) {
    assert.equal(p.enabled, true, `${p.id} enabled`);
    assert.ok(!p.line.startsWith(DISABLED_PREFIX), p.line);
  }
  assert.deepEqual(readdirSync(c.tmpHome), [], 'list_providers without a file creates nothing');
  await assertStderrClean(c, true);
});
