import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  NO_CLIPBOARD_PATH,
  clipboardShimPath,
  connectClient,
  type CallJsonResult,
  type ConnectedClient,
} from './helpers/client.ts';

/**
 * The four `research_*` tools end to end over stdio through the official SDK
 * client against the built server, in one or two server processes (a job
 * started in process A is imported and read in process B through the shared
 * on-disk store).
 *
 * CLIPBOARD HAZARD: `research_start` copies the wrapped prompt through
 * `pbcopy` on the server's PATH, and the real `/usr/bin/pbcopy` would
 * overwrite the developer's clipboard. Every session here is opened through
 * `connectResearch`, whose PATH is `NO_CLIPBOARD_PATH` (`/bin`) or the
 * clipboard shim's PATH (`clipboardShimPath()`), never the helper default
 * `/usr/bin:/bin`. The module-level assertions below stop the whole file if a
 * helper ever drifts; `pbpaste | shasum` before and after `npm test` is the
 * slice-level proof.
 *
 * Every tool call goes through `call`, which records the result text, and
 * every session's stderr is kept, so the last test (k) can assert the payload
 * hygiene of the whole file: no `@` anywhere, no brief or report text in an
 * error payload or a log line.
 */

assert.ok(!NO_CLIPBOARD_PATH.split(':').includes('/usr/bin'), 'NO_CLIPBOARD_PATH must never contain /usr/bin');
assert.ok(!clipboardShimPath().split(':').includes('/usr/bin'), 'clipboardShimPath() must never contain /usr/bin');

const IS_ROOT = process.getuid?.() === 0;
const JOB_ID = /^j_[0-9a-f]{16}$/;
const UNKNOWN_JOB = 'j_0000000000000000';
const BRIEF = 'Compare three note-taking apps for a small team.\nFocus on offline sync and export formats.';
const REPORT_MARKER = 'MARKER-7f3a9c';
const REPORT_CHARS = 60000;
const CAP = 20000;
const IMPORT_CAP = 2 * 1024 * 1024;
const STATE_DIR_NAME = 'sidequest-mcp';
const APPS = [
  { id: 'chatgpt-app', appName: 'ChatGPT', appUrl: 'https://chatgpt.com/' },
  { id: 'gemini-app', appName: 'Gemini', appUrl: 'https://gemini.google.com/app' },
  { id: 'claude-app', appName: 'Claude', appUrl: 'https://claude.ai/new' },
] as const;
const CLIS = ['codex-cli', 'gemini-cli'] as const;

interface ErrorJson {
  ok: false;
  error: string;
  message: string;
  fix: string;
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
  createdAt: string;
  finishedAt?: string;
  prompt?: string;
  appUrl?: string;
  source?: string;
  reportChars?: number;
}

interface ImportJson {
  ok: true;
  provider: string;
  jobId: string;
  status: string;
  source: string;
  reportChars: number;
  finishedAt: string;
  createdAt: string;
  meta: Record<string, unknown>;
}

interface ResultJson {
  ok: true;
  provider: string;
  text: string;
  truncated: boolean;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  meta: Record<string, unknown>;
  jobId: string;
  status: string;
  source?: string;
  reportChars?: number;
  createdAt: string;
  finishedAt?: string;
}

interface ProviderRow {
  id: string;
  auth: string;
  capabilities: unknown[];
  ok: boolean;
  line: string;
}

/** Every tool result text of this file, for the hygiene test. */
const RECORDED: Array<{ name: string; text: string; isError: boolean }> = [];
/** Every session's stderr reader, for the hygiene test. */
const STDERRS: Array<() => string> = [];

/** A 60 000-character report: a marker heading, then lines of x, so it has a few newlines in it. */
function buildReport(): string {
  let report = `# Report ${REPORT_MARKER}\n`;
  while (report.length < REPORT_CHARS) {
    report += `${'x'.repeat(Math.min(999, REPORT_CHARS - report.length - 1))}\n`;
  }
  assert.equal(report.length, REPORT_CHARS);
  return report;
}

/**
 * Every session goes through here: PATH is `NO_CLIPBOARD_PATH` unless the case
 * passes its own, and that one may not contain `/usr/bin` either.
 */
async function connectResearch(t: TestContext, env: Record<string, string> = {}): Promise<ConnectedClient> {
  const path = env.PATH ?? NO_CLIPBOARD_PATH;
  assert.ok(!path.split(':').includes('/usr/bin'), `a research session must never see /usr/bin on PATH: ${path}`);
  const c = await connectClient(t, { env: { ...env, PATH: path } });
  STDERRS.push(c.stderr);
  return c;
}

/** A tool call whose result text is recorded for the hygiene test. */
async function call(c: ConnectedClient, name: string, args: Record<string, unknown>): Promise<CallJsonResult> {
  const res = await c.callJson(name, args);
  RECORDED.push({ name, text: res.text, isError: res.isError });
  return res;
}

async function expectOk<T extends { ok: true }>(
  c: ConnectedClient,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = await call(c, name, args);
  assert.equal(res.isError, false, `${name}: ${res.text.slice(0, 500)}`);
  const json = res.json as T;
  assert.equal(json.ok, true, name);
  return json;
}

async function expectError(
  c: ConnectedClient,
  name: string,
  args: Record<string, unknown>,
  code: string,
): Promise<ErrorJson> {
  const res = await call(c, name, args);
  assert.equal(res.isError, true, `${name} must be an error result: ${res.text.slice(0, 500)}`);
  const err = res.json as ErrorJson;
  assert.equal(err.ok, false);
  assert.equal(err.error, code, res.text);
  assert.ok(err.fix.length > 0, `${name} must name a fix: ${res.text}`);
  return err;
}

async function startOk(c: ConnectedClient, provider: string): Promise<StartJson> {
  const json = await expectOk<StartJson>(c, 'research_start', { provider, brief: BRIEF });
  assert.equal(json.provider, provider);
  assert.equal(json.status, 'awaiting-user');
  assert.match(json.jobId, JOB_ID);
  return json;
}

/** A scratch directory (shared state root of two processes, or import files), removed with the test. */
function scratchDir(t: TestContext, prefix = 'sidequest-research-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sharedEnv(shared: string): Record<string, string> {
  return { HOME: shared, XDG_STATE_HOME: shared };
}

function jobsDir(root: string): string {
  return join(root, STATE_DIR_NAME, 'jobs');
}

function jobDirOf(root: string, jobId: string): string {
  return join(jobsDir(root), jobId);
}

function readJobFile(root: string, jobId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(jobDirOf(root, jobId), 'job.json'), 'utf8')) as Record<string, unknown>;
}

function readReportFile(root: string, jobId: string): string {
  return readFileSync(join(jobDirOf(root, jobId), 'report.md'), 'utf8');
}

/** A scratch path for the shim log, removed with the test. */
function shimLogPath(t: TestContext): string {
  return join(scratchDir(t, 'sidequest-researchlog-'), 'shim.log');
}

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

/** stderr arrives on its own pipe, so poll briefly instead of assuming ordering with stdout. */
async function waitFor(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
}

/** The `[sidequest-mcp]` lines of a server's stderr so far. */
function serverLogLines(c: ConnectedClient): string[] {
  return c
    .stderr()
    .split('\n')
    .filter((line) => line.includes('[sidequest-mcp]'));
}

/**
 * Read a 60k report through research_result in three windows at the 20k cap
 * and check every paging field; the windows must concatenate to `report`.
 */
async function readPaged(c: ConnectedClient, jobId: string, provider: string, report: string): Promise<void> {
  const first = await expectOk<ResultJson>(c, 'research_result', { jobId });
  assert.equal(first.provider, provider);
  assert.equal(first.truncated, true);
  assert.equal(first.totalChars, REPORT_CHARS);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, CAP);
  assert.ok(
    first.text.endsWith(`\n[truncated: showing characters 0–${CAP} of ${REPORT_CHARS}; call again with offset=${CAP} to continue]`),
    first.text.slice(-200),
  );
  assert.equal(first.jobId, jobId);
  assert.equal(first.status, 'done');
  assert.equal(first.source, 'claude-code');
  assert.equal(first.reportChars, REPORT_CHARS);
  assert.deepEqual(first.meta, {});
  assert.ok(!Number.isNaN(Date.parse(first.createdAt)), first.createdAt);
  assert.ok(!Number.isNaN(Date.parse(first.finishedAt ?? '')), first.finishedAt);
  assert.equal('prompt' in first, false, 'a finished report carries no prompt');
  assert.equal('appUrl' in first, false, 'a finished report carries no appUrl');

  const second = await expectOk<ResultJson>(c, 'research_result', { jobId, offset: CAP });
  assert.equal(second.truncated, true);
  assert.equal(second.offset, CAP);
  assert.equal(second.nextOffset, 2 * CAP);
  assert.equal(second.totalChars, REPORT_CHARS);

  const third = await expectOk<ResultJson>(c, 'research_result', { jobId, offset: 2 * CAP });
  assert.equal(third.truncated, false);
  assert.equal(third.offset, 2 * CAP);
  assert.equal(third.nextOffset, null);
  assert.equal(third.totalChars, REPORT_CHARS);
  assert.equal(third.status, 'done');

  const windows = [first, second, third].map((res) => res.text.split('\n[truncated:')[0] ?? '');
  for (const window of windows) assert.equal(window.length, CAP);
  assert.equal(windows.join(''), report, 'the three windows must concatenate to the report');
}

// ---------------------------------------------------------------------------
// a. research_start via each app with no clipboard tool on PATH
// ---------------------------------------------------------------------------

for (const app of APPS) {
  test(`a. research_start via ${app.id} on PATH=/bin: awaiting-user within a second, wrapped prompt, plain URL, clipboard skipped, job on disk`, async (t) => {
    const c = await connectResearch(t);
    const started = performance.now();
    const res = await call(c, 'research_start', { provider: app.id, brief: BRIEF });
    const elapsed = performance.now() - started;
    assert.equal(res.isError, false, res.text);
    assert.ok(elapsed < 1000, `research_start must answer within a second, took ${Math.round(elapsed)} ms`);

    const json = res.json as StartJson;
    assert.equal(json.ok, true);
    assert.equal(json.provider, app.id);
    assert.equal(json.status, 'awaiting-user');
    assert.match(json.jobId, JOB_ID);
    assert.equal(json.prompt.split(BRIEF).length, 2, 'the brief must appear verbatim exactly once');
    assert.ok(json.prompt.includes(app.appName), json.prompt);
    assert.ok(json.prompt.includes('## Brief'), json.prompt);
    assert.equal(json.appUrl, app.appUrl);
    assert.ok(!Number.isNaN(Date.parse(json.createdAt)), json.createdAt);
    assert.ok(String(json.meta.clipboard).startsWith('skipped'), JSON.stringify(json.meta));

    const dir = json.meta.jobDir;
    assert.equal(typeof dir, 'string');
    assert.ok(isAbsolute(dir as string), `jobDir must be absolute: ${String(dir)}`);
    assert.equal(dir, jobDirOf(c.tmpHome, json.jobId), 'jobs live under XDG_STATE_HOME/sidequest-mcp/jobs');
    assert.equal(statSync(dir as string).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir as string, 'job.json')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(dir as string, 'report.md')), false);

    const record = readJobFile(c.tmpHome, json.jobId);
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.id, json.jobId);
    assert.equal(record.provider, app.id);
    assert.equal(record.mode, 'handoff');
    assert.equal(record.status, 'awaiting-user');
    assert.equal(record.brief, BRIEF);
    assert.equal(record.prompt, json.prompt);
    assert.equal(record.appUrl, app.appUrl);
    assert.equal(record.createdAt, json.createdAt);

    await sleep(50);
    const lines = serverLogLines(c);
    assert.ok(!lines.some((line) => line.includes('] ask ')), `no ask line expected: ${lines.join('\n')}`);
    assert.ok(!lines.some((line) => line.includes('clipboard')), `no clipboard line when nothing ran: ${lines.join('\n')}`);
  });
}

// ---------------------------------------------------------------------------
// b. research_start via a CLI provider
// ---------------------------------------------------------------------------

test('b. research_start via codex-cli and gemini-cli: CapabilityNotSupported pointing at ask, no status check spawned, state dir untouched', async (t) => {
  const log = shimLogPath(t);
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_MODE: 'ok', SHIM_LOG: log });
  for (const id of CLIS) {
    const err = await expectError(c, 'research_start', { provider: id, brief: BRIEF }, 'CapabilityNotSupported');
    assert.equal(err.message, `${id} supports ask only`);
    assert.ok(err.fix.includes('ask'), err.fix);
    assert.equal(err.fix, `call ask with provider ${id}`);
  }
  assert.equal(existsSync(log), false, 'nothing may be spawned for a provider without research');
  assert.deepEqual(readdirSync(c.tmpHome), [], 'nothing may be written for a rejected start');
  await waitFor(() => c.stderr().includes('research_start gemini-cli: CapabilityNotSupported'), 'the research_start log line');
  assert.ok(c.stderr().includes('[sidequest-mcp] research_start codex-cli: CapabilityNotSupported'), c.stderr());
});

// ---------------------------------------------------------------------------
// c. status and result of an awaiting-user job
// ---------------------------------------------------------------------------

test('c. research_status and research_result on an awaiting-user job: status, prompt and URL, no text, never an error', async (t) => {
  const c = await connectResearch(t);
  const start = await startOk(c, 'chatgpt-app');
  for (const name of ['research_status', 'research_result'] as const) {
    const json = await expectOk<StatusJson>(c, name, { jobId: start.jobId });
    assert.equal(json.provider, 'chatgpt-app', name);
    assert.equal(json.jobId, start.jobId, name);
    assert.equal(json.status, 'awaiting-user', name);
    assert.equal(json.prompt, start.prompt, name);
    assert.equal(json.appUrl, 'https://chatgpt.com/', name);
    assert.equal(json.createdAt, start.createdAt, name);
    for (const absent of ['text', 'truncated', 'totalChars', 'nextOffset', 'finishedAt', 'source', 'reportChars']) {
      assert.equal(absent in json, false, `${name} must not carry ${absent}: ${JSON.stringify(json)}`);
    }
  }
  const withOffset = await expectOk<StatusJson>(c, 'research_result', { jobId: start.jobId, offset: 5 });
  assert.equal(withOffset.status, 'awaiting-user');
  assert.equal('text' in withOffset, false);
});

// ---------------------------------------------------------------------------
// d. two processes, import by text, paging
// ---------------------------------------------------------------------------

test('d. two processes, import by text: a job started in process A is imported in process B and paged in three 20k windows', async (t) => {
  const shared = scratchDir(t);
  const report = buildReport();

  const a = await connectResearch(t, sharedEnv(shared));
  const start = await startOk(a, 'chatgpt-app');
  assert.equal(start.meta.jobDir, jobDirOf(shared, start.jobId));
  await a.client.close();

  const b = await connectResearch(t, sharedEnv(shared));
  const importRes = await call(b, 'research_import', { jobId: start.jobId, text: report });
  assert.equal(importRes.isError, false, importRes.text);
  const imported = importRes.json as ImportJson;
  assert.equal(imported.ok, true);
  assert.equal(imported.provider, 'chatgpt-app');
  assert.equal(imported.jobId, start.jobId);
  assert.equal(imported.status, 'done');
  assert.equal(imported.source, 'claude-code');
  assert.equal(imported.reportChars, REPORT_CHARS);
  assert.ok(!Number.isNaN(Date.parse(imported.finishedAt)), imported.finishedAt);
  assert.equal(imported.createdAt, start.createdAt);
  assert.deepEqual(imported.meta, { importedFrom: 'text', bytes: REPORT_CHARS });
  assert.equal('text' in imported, false);
  assert.equal('prompt' in imported, false);
  assert.ok(!importRes.text.includes(REPORT_MARKER), 'the import result must not echo the report');

  await readPaged(b, start.jobId, 'chatgpt-app', report);
  assert.equal(readReportFile(shared, start.jobId), report, 'report.md on disk equals the report');

  const statusRes = await call(b, 'research_status', { jobId: start.jobId });
  assert.equal(statusRes.isError, false, statusRes.text);
  const status = statusRes.json as StatusJson;
  assert.equal(status.status, 'done');
  assert.equal(status.reportChars, REPORT_CHARS);
  assert.equal(status.source, 'claude-code');
  assert.equal(status.finishedAt, imported.finishedAt);
  assert.equal(status.prompt, start.prompt);
  assert.equal(status.appUrl, 'https://chatgpt.com/');
  assert.ok(!statusRes.text.includes(REPORT_MARKER), 'research_status must not carry the report');

  const record = readJobFile(shared, start.jobId);
  assert.equal(record.status, 'done');
  assert.equal(record.source, 'claude-code');
  assert.equal(record.reportChars, REPORT_CHARS);
  assert.equal(record.finishedAt, imported.finishedAt);
  assert.deepEqual(readdirSync(jobDirOf(shared, start.jobId)).sort(), ['job.json', 'report.md']);
});

// ---------------------------------------------------------------------------
// e. two processes, import by path, replace
// ---------------------------------------------------------------------------

test('e. two processes, import by path: an absolute path and ~/report.md (HOME is the shared dir); a second import needs replace: true', async (t) => {
  const shared = scratchDir(t);
  const report = buildReport();
  const file = join(shared, 'report.md');
  writeFileSync(file, report);

  const a = await connectResearch(t, sharedEnv(shared));
  const first = await startOk(a, 'gemini-app');
  const second = await startOk(a, 'gemini-app');
  assert.notEqual(first.jobId, second.jobId);
  await a.client.close();

  const b = await connectResearch(t, sharedEnv(shared));
  const byAbsolute = await expectOk<ImportJson>(b, 'research_import', { jobId: first.jobId, path: file });
  assert.equal(byAbsolute.provider, 'gemini-app');
  assert.equal(byAbsolute.status, 'done');
  assert.equal(byAbsolute.source, 'claude-code');
  assert.equal(byAbsolute.reportChars, REPORT_CHARS);
  assert.deepEqual(byAbsolute.meta, { importedFrom: 'path', bytes: REPORT_CHARS });
  await readPaged(b, first.jobId, 'gemini-app', report);
  assert.equal(readReportFile(shared, first.jobId), report);

  const byTilde = await expectOk<ImportJson>(b, 'research_import', { jobId: second.jobId, path: '~/report.md' });
  assert.equal(byTilde.status, 'done');
  assert.equal(byTilde.reportChars, REPORT_CHARS);
  assert.deepEqual(byTilde.meta, { importedFrom: 'path', bytes: REPORT_CHARS });
  assert.equal(readReportFile(shared, second.jobId), report);

  const again = await expectError(b, 'research_import', { jobId: first.jobId, path: file }, 'ImportRejected');
  assert.ok(again.message.includes('already done'), again.message);
  assert.ok(again.fix.includes('replace: true'), again.fix);
  assert.equal(readReportFile(shared, first.jobId), report, 'a rejected import leaves the report alone');

  const replaced = await expectOk<ImportJson>(b, 'research_import', {
    jobId: first.jobId,
    text: 'new report',
    replace: true,
  });
  assert.equal(replaced.status, 'done');
  assert.equal(replaced.reportChars, 10);
  assert.deepEqual(replaced.meta, { importedFrom: 'text', bytes: 10 });
  assert.ok(replaced.finishedAt >= byAbsolute.finishedAt, 'finishedAt moves forward on replace');

  const result = await expectOk<ResultJson>(b, 'research_result', { jobId: first.jobId });
  assert.equal(result.text, 'new report');
  assert.equal(result.truncated, false);
  assert.equal(result.totalChars, 10);
  assert.equal(result.nextOffset, null);
  assert.equal(result.reportChars, 10);
  assert.equal(readReportFile(shared, first.jobId), 'new report');
});

// ---------------------------------------------------------------------------
// f. rejections
// ---------------------------------------------------------------------------

test('f. rejections: unknown and malformed ids, blank / double / missing payloads, oversize text and file, bad paths; each names its fix and leaves the job untouched', async (t) => {
  const c = await connectResearch(t);
  const files = scratchDir(t, 'sidequest-research-files-');
  const real = realpathSync(files);
  const start = await startOk(c, 'claude-app');
  const jobDir = jobDirOf(c.tmpHome, start.jobId);
  const recordBefore = readFileSync(join(jobDir, 'job.json'), 'utf8');

  // Unknown and malformed ids: JobNotFound from the store, before any provider code.
  for (const bad of [UNKNOWN_JOB, '../etc', 'j', 'J_0000000000000000']) {
    for (const name of ['research_status', 'research_result'] as const) {
      const err = await expectError(c, name, { jobId: bad }, 'JobNotFound');
      assert.ok(err.message.includes('not found'), `${name} ${bad}: ${err.message}`);
      assert.ok(err.fix.includes('research_start'), err.fix);
    }
    const err = await expectError(c, 'research_import', { jobId: bad, text: 'report' }, 'JobNotFound');
    assert.ok(err.message.includes('not found'), err.message);
  }
  assert.deepEqual(readdirSync(jobsDir(c.tmpHome)), [start.jobId], 'no directory may appear for a bad id');

  const jobId = start.jobId;
  const blank = await expectError(c, 'research_import', { jobId, text: '  \n' }, 'ImportRejected');
  assert.ok(blank.message.includes('empty'), blank.message);

  const both = await expectError(c, 'research_import', { jobId, text: 'report', path: join(files, 'report.md') }, 'ImportRejected');
  assert.ok(both.message.includes('exactly one of text or path'), both.message);
  const neither = await expectError(c, 'research_import', { jobId }, 'ImportRejected');
  assert.ok(neither.message.includes('exactly one of text or path'), neither.message);

  // Oversize text: the 2.1 MB message crosses the transport and is rejected by the byte cap.
  const big = 'y'.repeat(IMPORT_CAP + 1);
  const overText = await expectError(c, 'research_import', { jobId, text: big }, 'ImportRejected');
  assert.ok(overText.message.includes(String(IMPORT_CAP + 1)), overText.message);
  assert.ok(overText.message.includes('SIDEQUEST_IMPORT_MAX_BYTES'), overText.message);
  assert.ok(overText.fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'), overText.fix);

  const bigFile = join(files, 'big.md');
  writeFileSync(bigFile, big);
  assert.equal(statSync(bigFile).size, IMPORT_CAP + 1);
  const overFile = await expectError(c, 'research_import', { jobId, path: bigFile }, 'ImportRejected');
  assert.ok(overFile.message.includes(String(IMPORT_CAP + 1)), overFile.message);
  assert.ok(overFile.message.includes('bytes'), overFile.message);
  assert.ok(overFile.message.includes('SIDEQUEST_IMPORT_MAX_BYTES'), overFile.message);
  assert.ok(overFile.message.includes(join(real, 'big.md')), overFile.message);

  const directory = await expectError(c, 'research_import', { jobId, path: files }, 'ImportRejected');
  assert.ok(directory.message.includes('not a regular file'), directory.message);
  assert.ok(directory.message.includes(real), directory.message);

  const missingPath = join(files, 'missing.md');
  const missing = await expectError(c, 'research_import', { jobId, path: missingPath }, 'ImportRejected');
  assert.ok(missing.message.includes('not found'), missing.message);
  assert.ok(missing.message.includes(missingPath), missing.message);

  const jsonPath = join(files, 'report.json');
  writeFileSync(jsonPath, 'report');
  const wrongExtension = await expectError(c, 'research_import', { jobId, path: jsonPath }, 'ImportRejected');
  assert.ok(wrongExtension.message.includes('.md'), wrongExtension.message);
  assert.ok(wrongExtension.message.includes(join(real, 'report.json')), wrongExtension.message);

  mkdirSync(join(files, '.hidden'));
  const hiddenPath = join(files, '.hidden', 'report.md');
  writeFileSync(hiddenPath, 'report');
  const hidden = await expectError(c, 'research_import', { jobId, path: hiddenPath }, 'ImportRejected');
  assert.ok(hidden.message.includes('hidden'), hidden.message);
  assert.ok(hidden.message.includes(join(real, '.hidden', 'report.md')), hidden.message);

  const relative = await expectError(c, 'research_import', { jobId, path: 'report.md' }, 'ImportRejected');
  assert.ok(relative.message.includes('relative'), relative.message);
  assert.ok(relative.message.includes('report.md'), relative.message);

  if (!IS_ROOT) {
    const locked = join(files, 'locked.md');
    writeFileSync(locked, 'report');
    chmodSync(locked, 0o000);
    const unreadable = await expectError(c, 'research_import', { jobId, path: locked }, 'ImportRejected');
    assert.ok(unreadable.message.includes('not readable'), unreadable.message);
    assert.ok(unreadable.message.includes(join(real, 'locked.md')), unreadable.message);
  }

  // Nothing above may have touched the job.
  assert.equal(readFileSync(join(jobDir, 'job.json'), 'utf8'), recordBefore, 'job.json must be unchanged');
  assert.equal(existsSync(join(jobDir, 'report.md')), false, 'no report may be written by a rejected import');
  assert.deepEqual(readdirSync(jobsDir(c.tmpHome)), [start.jobId]);
  const status = await expectOk<StatusJson>(c, 'research_status', { jobId });
  assert.equal(status.status, 'awaiting-user');

  // The job is still importable afterwards.
  const fine = await expectOk<ImportJson>(c, 'research_import', { jobId, text: 'fine' });
  assert.equal(fine.status, 'done');
  assert.equal(fine.reportChars, 4);
});

// ---------------------------------------------------------------------------
// g. state dir failures
// ---------------------------------------------------------------------------

test('g. unwritable state dir: research_start is a ConfigError naming the dir and SIDEQUEST_STATE_DIR, while ask still works in the same session', async (t) => {
  const log = shimLogPath(t);
  const scratch = scratchDir(t, 'sidequest-research-state-');
  const fileNotDir = join(scratch, 'file-not-dir');
  writeFileSync(fileNotDir, 'not a directory');
  const c = await connectResearch(t, {
    PATH: clipboardShimPath(),
    SHIM_MODE: 'ok',
    SHIM_LOG: log,
    XDG_STATE_HOME: join(fileNotDir, 'below'),
  });

  const err = await expectError(c, 'research_start', { provider: 'chatgpt-app', brief: BRIEF }, 'ConfigError');
  assert.ok(err.message.includes(join('below', STATE_DIR_NAME)), err.message);
  assert.ok(err.message.includes('not writable'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_STATE_DIR'), err.fix);
  assert.equal(existsSync(log), false, 'no clipboard copy may run when the job could not be written');
  await waitFor(() => c.stderr().includes('research_start chatgpt-app: ConfigError'), 'the research_start log line');

  const ask = await expectOk<{ ok: true; text: string }>(c, 'ask', { provider: 'codex-cli', prompt: 'What is new?' });
  assert.ok(ask.text.startsWith('Shim codex answer'), ask.text);
  assert.deepEqual(readdirSync(scratch), ['file-not-dir'], 'the broken state dir is left as it was');
});

test('g. no HOME and no XDG_STATE_HOME: ConfigError naming SIDEQUEST_STATE_DIR; SIDEQUEST_STATE_DIR moves the store', async (t) => {
  const homeless = await connectResearch(t, { HOME: '', XDG_STATE_HOME: '' });
  const startErr = await expectError(homeless, 'research_start', { provider: 'chatgpt-app', brief: BRIEF }, 'ConfigError');
  assert.ok(startErr.message.includes('HOME'), startErr.message);
  assert.ok(startErr.fix.includes('SIDEQUEST_STATE_DIR'), startErr.fix);
  const statusErr = await expectError(homeless, 'research_status', { jobId: UNKNOWN_JOB }, 'ConfigError');
  assert.ok(statusErr.fix.includes('SIDEQUEST_STATE_DIR'), statusErr.fix);
  assert.deepEqual(readdirSync(homeless.tmpHome), []);

  const scratch = scratchDir(t, 'sidequest-research-custom-');
  const custom = join(scratch, 'custom');
  const c = await connectResearch(t, { SIDEQUEST_STATE_DIR: custom });
  const start = await startOk(c, 'claude-app');
  assert.equal(start.meta.jobDir, join(custom, 'jobs', start.jobId));
  assert.deepEqual(readdirSync(join(custom, 'jobs')), [start.jobId]);
  assert.deepEqual(readdirSync(c.tmpHome), [], 'nothing under XDG_STATE_HOME when SIDEQUEST_STATE_DIR is set');
  const status = await expectOk<StatusJson>(c, 'research_status', { jobId: start.jobId });
  assert.equal(status.status, 'awaiting-user');
});

// ---------------------------------------------------------------------------
// h. clipboard through the server (shim only, never the real tool)
// ---------------------------------------------------------------------------

test('h. clipboard copied through the shim: the exact prompt reaches the tool, one clipboard log line, no ask line', async (t) => {
  const log = shimLogPath(t);
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_LOG: log });
  const start = await startOk(c, 'chatgpt-app');
  assert.equal(start.meta.clipboard, 'copied');
  assert.deepEqual(logLines(log).map((line) => line.trimEnd()), ['pbcopy'], 'the tool runs once with no arguments');
  assert.equal(readFileSync(`${log}.clip`, 'utf8'), start.prompt, 'the clipboard receives the prompt exactly');

  await waitFor(() => /\[sidequest-mcp\] clipboard pbcopy: exit in \d+ ms/.test(c.stderr()), 'the clipboard log line');
  const lines = serverLogLines(c);
  assert.equal(lines.filter((line) => /clipboard pbcopy: exit in \d+ ms/.test(line)).length, 1, lines.join('\n'));
  assert.ok(!lines.some((line) => line.includes('] ask ')), lines.join('\n'));
});

test('h. SIDEQUEST_CLIPBOARD=0: the copy is disabled and nothing is spawned', async (t) => {
  const log = shimLogPath(t);
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_LOG: log, SIDEQUEST_CLIPBOARD: '0' });
  const start = await startOk(c, 'gemini-app');
  assert.ok(String(start.meta.clipboard).startsWith('disabled'), JSON.stringify(start.meta));
  assert.equal(existsSync(log), false, 'the shim must not run');
  assert.equal(existsSync(`${log}.clip`), false);
  assert.ok(existsSync(join(start.meta.jobDir as string, 'job.json')));
});

test('h. SHIM_CLIP_MODE=timeout: a hung clipboard tool is killed, the start still succeeds with failed (timeout), the job is on disk', async (t) => {
  const log = shimLogPath(t);
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_LOG: log, SHIM_CLIP_MODE: 'timeout' });
  const started = performance.now();
  const start = await startOk(c, 'claude-app');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 6000, `the 3 s clipboard timeout must bound the call, took ${Math.round(elapsed)} ms`);
  assert.equal(start.meta.clipboard, 'failed (timeout)');
  assert.ok(existsSync(join(start.meta.jobDir as string, 'job.json')), 'the job is written before the clipboard step');

  const pidsLine = logLines(log).find((line) => line.startsWith('pids '));
  assert.ok(pidsLine, `SHIM_LOG must contain a pids line; got ${JSON.stringify(logLines(log))}`);
  const pid = Number(pidsLine.slice('pids '.length));
  assert.ok(Number.isInteger(pid) && pid > 1, pidsLine);
  await waitDead(pid, 2000);
  await waitFor(() => /clipboard pbcopy: timeout in \d+ ms/.test(c.stderr()), 'the clipboard timeout log line');
});

test('h. SHIM_CLIP_MODE=fail: failed (exit 1); the tool stderr with an email reaches neither the result nor the server log', async (t) => {
  const log = shimLogPath(t);
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_LOG: log, SHIM_CLIP_MODE: 'fail' });
  const res = await call(c, 'research_start', { provider: 'chatgpt-app', brief: BRIEF });
  assert.equal(res.isError, false, res.text);
  const start = res.json as StartJson;
  assert.equal(start.status, 'awaiting-user');
  assert.equal(start.meta.clipboard, 'failed (exit 1)');
  assert.ok(!res.text.includes('@'), res.text);
  await waitFor(() => /clipboard pbcopy: exit in \d+ ms/.test(c.stderr()), 'the clipboard log line');
  assert.ok(!c.stderr().includes('@'), c.stderr());
  assert.ok(!c.stderr().includes('shim pbcopy failed'), 'the tool stderr must not be echoed');
});

test('h. SIDEQUEST_CLIPBOARD=maybe and SIDEQUEST_IMPORT_MAX_BYTES=abc: ConfigError naming the key, before any disk access', async (t) => {
  const badClipboard = await connectResearch(t, { SIDEQUEST_CLIPBOARD: 'maybe' });
  const err = await expectError(badClipboard, 'research_start', { provider: 'chatgpt-app', brief: BRIEF }, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_CLIPBOARD'), err.message);
  assert.ok(err.message.includes('maybe'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_CLIPBOARD'), err.fix);
  assert.deepEqual(readdirSync(badClipboard.tmpHome), [], 'the config is read before the job is written');

  const badCap = await connectResearch(t, { SIDEQUEST_IMPORT_MAX_BYTES: 'abc' });
  const capErr = await expectError(badCap, 'research_import', { jobId: UNKNOWN_JOB, text: 'report' }, 'ConfigError');
  assert.ok(capErr.message.includes('SIDEQUEST_IMPORT_MAX_BYTES'), capErr.message);
  assert.ok(capErr.message.includes('abc'), capErr.message);
  assert.ok(capErr.fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'), capErr.fix);
  assert.deepEqual(readdirSync(badCap.tmpHome), []);
});

// ---------------------------------------------------------------------------
// i. list_providers capabilities
// ---------------------------------------------------------------------------

test('i. list_providers with the shims: capabilities ask for the CLIs and research for the apps, lines ready / ready (handoff)', async (t) => {
  const c = await connectResearch(t, { PATH: clipboardShimPath(), SHIM_MODE: 'ok' });
  const json = await expectOk<{ ok: true; providers: ProviderRow[] }>(c, 'list_providers', {});
  assert.deepEqual(
    json.providers.map((row) => row.id),
    ['codex-cli', 'gemini-cli', 'chatgpt-app', 'gemini-app', 'claude-app'],
  );
  for (const row of json.providers) {
    assert.equal(row.ok, true, row.id);
    if (row.auth === 'subscription-cli') {
      assert.deepEqual(row.capabilities, ['ask'], row.id);
      assert.equal(row.line, 'ready', row.id);
    } else {
      assert.equal(row.auth, 'handoff', row.id);
      assert.deepEqual(row.capabilities, ['research'], row.id);
      assert.equal(row.line, 'ready (handoff)', row.id);
    }
  }
});

// ---------------------------------------------------------------------------
// j. startup side effects
// ---------------------------------------------------------------------------

test('j. startup side effects: connect, tools/list, list_providers and the read tools on an unknown job write nothing; the first write is research_start', async (t) => {
  const c = await connectResearch(t);
  await c.client.listTools();
  await expectOk<{ ok: true }>(c, 'list_providers', {});
  await expectError(c, 'research_status', { jobId: UNKNOWN_JOB }, 'JobNotFound');
  await expectError(c, 'research_result', { jobId: UNKNOWN_JOB }, 'JobNotFound');
  await expectError(c, 'research_import', { jobId: UNKNOWN_JOB, text: 'report' }, 'JobNotFound');
  assert.deepEqual(readdirSync(c.tmpHome), [], 'nothing may be written before the first research_start');

  const start = await startOk(c, 'chatgpt-app');
  assert.deepEqual(readdirSync(c.tmpHome), [STATE_DIR_NAME]);
  assert.deepEqual(readdirSync(jobsDir(c.tmpHome)), [start.jobId]);
  assert.deepEqual(readdirSync(jobDirOf(c.tmpHome, start.jobId)), ['job.json']);
});

// ---------------------------------------------------------------------------
// k. payload hygiene over every case above (must stay the last test)
// ---------------------------------------------------------------------------

test('k. payload hygiene across every case: no @ in any result or log line; error payloads and stderr never carry the brief or the report', () => {
  assert.ok(RECORDED.length >= 40, `expected the cases above to record many calls, got ${RECORDED.length}`);
  assert.ok(STDERRS.length >= 15, `expected one stderr per session, got ${STDERRS.length}`);
  const briefLine = BRIEF.split('\n')[0] ?? BRIEF;
  for (const rec of RECORDED) {
    assert.ok(!rec.text.includes('@'), `${rec.name}: ${rec.text.slice(0, 200)}`);
    if (rec.isError) {
      assert.ok(!rec.text.includes(briefLine), `${rec.name} error must not echo the brief: ${rec.text.slice(0, 200)}`);
      assert.ok(!rec.text.includes(REPORT_MARKER), `${rec.name} error must not echo the report: ${rec.text.slice(0, 200)}`);
      assert.ok(!rec.text.includes('xxxxxxxx'), `${rec.name} error must not echo report lines: ${rec.text.slice(0, 200)}`);
    }
  }
  for (const stderr of STDERRS) {
    const text = stderr();
    assert.ok(!text.includes('@'), text);
    assert.ok(!text.includes(briefLine), 'the brief must never be logged');
    assert.ok(!text.includes(REPORT_MARKER), 'the report must never be logged');
    assert.ok(!text.includes('internal error'), `no InternalError may have been raised:\n${text}`);
  }
});
