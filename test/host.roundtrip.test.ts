import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FRAME_PREFIX_BYTES, decodePrefix, encodeFrame } from '../src/host/framing.ts';
import { BRIEF_PREVIEW_CHARS } from '../src/host/messages.ts';
import {
  NO_CLIPBOARD_PATH,
  clipboardShimPath,
  connectClient,
  type CallJsonResult,
  type ConnectedClient,
} from './helpers/client.ts';

/**
 * Cross-process round trip (D033 suite 2): the store promise proven across
 * three processes. A job started by the MCP server in process A
 * (`research_start`, the Claude Code side) is imported by the Chrome native
 * messaging host `dist/host/index.js` in process B (one `import` frame, as
 * the extension sends it) and read back by a fresh server in process C
 * (`research_status`, `research_result`), while A, still connected, sees the
 * same `done` record because nothing is cached in memory. The host's `list`
 * must show the job before the import and not after, and the two importers
 * must reject a second import without `replace` with the same error.
 *
 * Every process shares one temp HOME / XDG_STATE_HOME (`scratchDir`), so the
 * store is `<shared>/sidequest-mcp/jobs`; the dir is removed in `t.after`
 * and nothing is written anywhere else. The servers get the clipboard shim's
 * PATH (never `/usr/bin`: the real pbcopy would overwrite the developer's
 * clipboard); the host gets `/bin` only, as Chrome would give it no more.
 */

assert.ok(!NO_CLIPBOARD_PATH.split(':').includes('/usr/bin'), 'NO_CLIPBOARD_PATH must never contain /usr/bin');
assert.ok(!clipboardShimPath().split(':').includes('/usr/bin'), 'clipboardShimPath() must never contain /usr/bin');

const DIST_HOST = fileURLToPath(new URL('../dist/host/index.js', import.meta.url));
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const STATE_DIR_NAME = 'sidequest-mcp';
const PROVIDER = 'chatgpt-app';
const JOB_ID = /^j_[0-9a-f]{16}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LOG_LINE = /^\[sidequest-mcp-host\] (list|import): (ok|[A-Za-z]+) in \d+ ms$/;
/** Longer than `BRIEF_PREVIEW_CHARS`, so the `list` row must cut it. */
const BRIEF =
  'Compare the three leading note-taking apps for a distributed team of twelve people.\n' +
  'Focus on offline sync, export formats and the per-seat price; cite every number you use.';
const REPORT_CHARS = 25_000;
/** The default `outputCap`; `research_result` pages a 25 000-character report in two windows. */
const CAP = 20_000;
const MARKER = 'MARKER-5c1e2b';
const NON_ASCII_LINE = 'Résumé — 日本語 ✓ emoji 🚀';
const HOST_REPORT = `# Host report ${MARKER}\n\nImported through the extension.\n`;
const TOOL_REPORT = `# Tool report ${MARKER}\n\nImported through research_import.\n`;

assert.ok(BRIEF.length > BRIEF_PREVIEW_CHARS, 'the brief must be longer than the list preview');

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

interface HostRun {
  /** The decoded single reply frame. */
  reply: Record<string, unknown>;
  stderr: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A 25 000-character report: a marker heading, a non-ASCII line, then lines of x (a few newlines in it). */
function buildReport(): string {
  let report = `# Report ${MARKER}\n\n${NON_ASCII_LINE}\n\n`;
  while (report.length < REPORT_CHARS) {
    report += `${'x'.repeat(Math.min(999, REPORT_CHARS - report.length - 1))}\n`;
  }
  assert.equal(report.length, REPORT_CHARS);
  return report;
}

/** The shared state root of every process in a case, removed with the test. */
function scratchDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-roundtrip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readReportFile(shared: string, jobId: string): string {
  return readFileSync(join(shared, STATE_DIR_NAME, 'jobs', jobId, 'report.md'), 'utf8');
}

function readJobFile(shared: string, jobId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(shared, STATE_DIR_NAME, 'jobs', jobId, 'job.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** A server process on the shared state root with the clipboard shim's PATH (never `/usr/bin`). */
async function connectShared(t: TestContext, shared: string): Promise<ConnectedClient> {
  const path = clipboardShimPath();
  assert.ok(!path.split(':').includes('/usr/bin'), `a research session must never see /usr/bin on PATH: ${path}`);
  return connectClient(t, { env: { HOME: shared, XDG_STATE_HOME: shared, PATH: path } });
}

async function expectOk<T extends { ok: true }>(
  c: ConnectedClient,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res: CallJsonResult = await c.callJson(name, args);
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
  const res = await c.callJson(name, args);
  assert.equal(res.isError, true, `${name} must be an error result: ${res.text.slice(0, 500)}`);
  const err = res.json as ErrorJson;
  assert.equal(err.ok, false);
  assert.equal(err.error, code, res.text);
  assert.ok(err.fix.length > 0, `${name} must name a fix: ${res.text}`);
  return err;
}

async function startOk(c: ConnectedClient): Promise<StartJson> {
  const json = await expectOk<StartJson>(c, 'research_start', { provider: PROVIDER, brief: BRIEF });
  assert.equal(json.provider, PROVIDER);
  assert.equal(json.status, 'awaiting-user');
  assert.match(json.jobId, JOB_ID);
  return json;
}

/** Every frame in `stdout`, in order; a dangling prefix or a short body fails the case. */
function decodeFrames(stdout: Buffer): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  let offset = 0;
  while (offset < stdout.length) {
    assert.ok(stdout.length - offset >= FRAME_PREFIX_BYTES, `dangling ${stdout.length - offset} byte(s) after the last frame`);
    const length = decodePrefix(stdout.subarray(offset, offset + FRAME_PREFIX_BYTES));
    const start = offset + FRAME_PREFIX_BYTES;
    assert.ok(start + length <= stdout.length, `frame declares ${length} bytes but only ${stdout.length - start} follow`);
    frames.push(JSON.parse(stdout.subarray(start, start + length).toString('utf8')) as Record<string, unknown>);
    offset = start + length;
  }
  return frames;
}

/**
 * Spawn the built host as Chrome does (`node dist/host/index.js <origin>`,
 * HOME and XDG_STATE_HOME at the shared root, PATH `/bin` only), send one
 * request frame, close stdin and collect everything. Asserts exit 0 and
 * exactly one reply frame on stdout.
 */
function runHost(shared: string, request: unknown): Promise<HostRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_HOST, ORIGIN], {
      env: { HOME: shared, XDG_STATE_HOME: shared, PATH: NO_CLIPBOARD_PATH },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const stderr = Buffer.concat(err).toString('utf8');
        assert.equal(code, 0, `host must exit 0; stderr: ${stderr}`);
        const frames = decodeFrames(Buffer.concat(out));
        assert.equal(frames.length, 1, `exactly one reply frame on stdout, got ${frames.length}`);
        resolve({ reply: frames[0] as Record<string, unknown>, stderr });
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin.end(encodeFrame(request));
  });
}

/** Exactly one stderr line of the pinned shape, naming `type` and `outcome`. */
function expectLog(run: HostRun, type: 'list' | 'import', outcome: string): void {
  const lines = run.stderr.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 1, `exactly one stderr line, got: ${JSON.stringify(run.stderr)}`);
  const match = (lines[0] ?? '').match(LOG_LINE);
  assert.ok(match, `stderr line must match ${LOG_LINE}, got ${JSON.stringify(lines[0])}`);
  assert.equal(match[1], type);
  assert.equal(match[2], outcome);
}

/** A host `import` reply with every field pinned; returns `finishedAt`. */
function expectImported(run: HostRun, jobId: string, text: string): string {
  const reply = run.reply;
  assert.deepEqual(
    Object.keys(reply).sort(),
    ['bytes', 'finishedAt', 'id', 'ok', 'provider', 'reportChars', 'source', 'status'],
    JSON.stringify(reply),
  );
  assert.equal(reply.ok, true);
  assert.equal(reply.id, jobId);
  assert.equal(reply.provider, PROVIDER);
  assert.equal(reply.status, 'done');
  assert.equal(reply.source, 'extension');
  assert.equal(reply.reportChars, text.length);
  assert.equal(reply.bytes, Buffer.byteLength(text, 'utf8'));
  assert.match(String(reply.finishedAt), ISO_DATE);
  expectLog(run, 'import', 'ok');
  return reply.finishedAt as string;
}

// ---------------------------------------------------------------------------
// a. server A starts, host imports 25 000 characters, fresh server C reads
// ---------------------------------------------------------------------------

test('a. research_start in process A, host import of a 25 000-character report (marker and non-ASCII line), fresh process C reads done and pages it at the default cap; A sees done too', async (t) => {
  const shared = scratchDir(t);
  const report = buildReport();

  const a = await connectShared(t, shared);
  const start = await startOk(a);
  const { jobId } = start;
  assert.equal(readJobFile(shared, jobId).status, 'awaiting-user');

  // Process B: the host, one import frame, one reply, exit 0.
  const imported = await runHost(shared, { type: 'import', id: jobId, text: report });
  const finishedAt = expectImported(imported, jobId, report);
  assert.equal(imported.reply.reportChars, REPORT_CHARS);
  assert.ok((imported.reply.bytes as number) > REPORT_CHARS, 'the non-ASCII line makes the UTF-8 size exceed the character count');
  assert.equal(readReportFile(shared, jobId), report, 'the report is on disk exactly as sent');
  const record = readJobFile(shared, jobId);
  assert.equal(record.status, 'done');
  assert.equal(record.source, 'extension');
  assert.equal(record.reportChars, REPORT_CHARS);
  assert.equal(record.finishedAt, finishedAt);

  // Process C: a fresh server on the same store sees what the host wrote.
  const c = await connectShared(t, shared);
  const status = await expectOk<StatusJson>(c, 'research_status', { jobId });
  assert.equal(status.provider, PROVIDER);
  assert.equal(status.status, 'done');
  assert.equal(status.source, 'extension');
  assert.equal(status.finishedAt, finishedAt);
  assert.equal(status.reportChars, REPORT_CHARS);
  assert.equal(status.createdAt, start.createdAt);

  const first = await expectOk<ResultJson>(c, 'research_result', { jobId });
  assert.equal(first.provider, PROVIDER);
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
  assert.equal(first.source, 'extension');
  assert.equal(first.reportChars, REPORT_CHARS);
  assert.equal(first.finishedAt, finishedAt);
  assert.deepEqual(first.meta, {});
  assert.equal('prompt' in first, false, 'a finished report carries no prompt');
  assert.equal('appUrl' in first, false, 'a finished report carries no appUrl');

  const second = await expectOk<ResultJson>(c, 'research_result', { jobId, offset: CAP });
  assert.equal(second.truncated, false);
  assert.equal(second.offset, CAP);
  assert.equal(second.nextOffset, null);
  assert.equal(second.totalChars, REPORT_CHARS);
  assert.equal(second.text.length, REPORT_CHARS - CAP);

  const window = first.text.split('\n[truncated:')[0] ?? '';
  assert.equal(window.length, CAP);
  const joined = window + second.text;
  assert.equal(joined, report, 'the two windows must concatenate to the report');
  assert.ok(Buffer.from(joined, 'utf8').equals(Buffer.from(report, 'utf8')), 'byte for byte');
  assert.ok(joined.includes(`# Report ${MARKER}\n`), 'the marker line survives');
  assert.ok(joined.includes(`${NON_ASCII_LINE}\n`), 'the non-ASCII line survives');

  // Process A, still connected, reads the disk too: no in-memory cache.
  const viaA = await expectOk<StatusJson>(a, 'research_status', { jobId });
  assert.equal(viaA.status, 'done');
  assert.equal(viaA.source, 'extension');
  assert.equal(viaA.finishedAt, finishedAt);
  assert.equal(viaA.reportChars, REPORT_CHARS);
  const viaAResult = await expectOk<ResultJson>(a, 'research_result', { jobId });
  assert.equal(viaAResult.text, first.text, 'A and C page the same first window');
  assert.equal(viaAResult.nextOffset, CAP);
});

// ---------------------------------------------------------------------------
// b. the host's list before and after the import
// ---------------------------------------------------------------------------

test("b. the host's list is empty before any job, shows the started job once with briefPreview (never the prompt) and no longer after the import", async (t) => {
  const shared = scratchDir(t);
  const stateDir = join(shared, STATE_DIR_NAME);

  const empty = await runHost(shared, { type: 'list' });
  assert.deepEqual(empty.reply, { ok: true, jobs: [], truncated: false, stateDir });
  expectLog(empty, 'list', 'ok');

  const a = await connectShared(t, shared);
  const start = await startOk(a);

  const listed = await runHost(shared, { type: 'list' });
  assert.equal(listed.reply.ok, true);
  assert.equal(listed.reply.truncated, false);
  assert.equal(listed.reply.stateDir, stateDir);
  const jobs = listed.reply.jobs as Array<Record<string, unknown>>;
  assert.equal(jobs.length, 1, JSON.stringify(jobs));
  assert.deepEqual(jobs[0], {
    id: start.jobId,
    provider: PROVIDER,
    appUrl: start.appUrl,
    createdAt: start.createdAt,
    briefPreview: BRIEF.slice(0, BRIEF_PREVIEW_CHARS),
  });
  assert.equal(String(jobs[0]?.briefPreview).length, BRIEF_PREVIEW_CHARS);
  const wire = JSON.stringify(listed.reply);
  assert.ok(!wire.includes(JSON.stringify(start.prompt).slice(1, -1)), 'a list row never carries the prompt');
  assert.ok(!wire.includes(JSON.stringify(BRIEF).slice(1, -1)), 'a list row never carries the whole brief');
  expectLog(listed, 'list', 'ok');

  const imported = await runHost(shared, { type: 'import', id: start.jobId, text: HOST_REPORT });
  expectImported(imported, start.jobId, HOST_REPORT);

  const after = await runHost(shared, { type: 'list' });
  assert.deepEqual(after.reply, { ok: true, jobs: [], truncated: false, stateDir });
  expectLog(after, 'list', 'ok');

  const status = await expectOk<StatusJson>(a, 'research_status', { jobId: start.jobId });
  assert.equal(status.status, 'done');
  assert.equal(status.source, 'extension');
  assert.equal(status.reportChars, HOST_REPORT.length);
});

// ---------------------------------------------------------------------------
// c. the two importers agree on a second import
// ---------------------------------------------------------------------------

test('c. research_import without replace on a host-imported job and the host import without replace on a research_import job are both ImportRejected with the same message shape and fix; replace: true flips the source either way', async (t) => {
  const shared = scratchDir(t);
  const a = await connectShared(t, shared);
  const byHost = await startOk(a);
  const byTool = await startOk(a);
  assert.notEqual(byHost.jobId, byTool.jobId);

  const hostImport = await runHost(shared, { type: 'import', id: byHost.jobId, text: HOST_REPORT });
  const hostFinishedAt = expectImported(hostImport, byHost.jobId, HOST_REPORT);
  const toolImport = await expectOk<ImportJson>(a, 'research_import', { jobId: byTool.jobId, text: TOOL_REPORT });
  assert.equal(toolImport.status, 'done');
  assert.equal(toolImport.source, 'claude-code');
  assert.equal(toolImport.reportChars, TOOL_REPORT.length);

  // Claude Code on the host's job, the host on Claude Code's job: the same rejection.
  const toolRejected = await expectError(
    a,
    'research_import',
    { jobId: byHost.jobId, text: 'overwrite attempt' },
    'ImportRejected',
  );
  const hostRejected = await runHost(shared, { type: 'import', id: byTool.jobId, text: 'overwrite attempt' });
  assert.equal(hostRejected.reply.ok, false, JSON.stringify(hostRejected.reply));
  assert.deepEqual(Object.keys(hostRejected.reply).sort(), ['error', 'fix', 'message', 'ok']);
  expectLog(hostRejected, 'import', 'ImportRejected');

  assert.equal(hostRejected.reply.error, 'ImportRejected');
  assert.equal(hostRejected.reply.error, toolRejected.error, 'the two importers must report the same error code');
  assert.equal(toolRejected.message, `job ${byHost.jobId} is already done`);
  assert.equal(hostRejected.reply.message, `job ${byTool.jobId} is already done`);
  assert.equal(hostRejected.reply.fix, toolRejected.fix, 'the two importers must name the same fix');
  assert.ok(toolRejected.fix.includes('replace: true'), toolRejected.fix);

  // Neither rejection touched a report or a record.
  assert.equal(readReportFile(shared, byHost.jobId), HOST_REPORT);
  assert.equal(readReportFile(shared, byTool.jobId), TOOL_REPORT);
  const hostStatus = await expectOk<StatusJson>(a, 'research_status', { jobId: byHost.jobId });
  assert.equal(hostStatus.source, 'extension');
  assert.equal(hostStatus.finishedAt, hostFinishedAt);
  assert.equal(hostStatus.reportChars, HOST_REPORT.length);
  const toolStatus = await expectOk<StatusJson>(a, 'research_status', { jobId: byTool.jobId });
  assert.equal(toolStatus.source, 'claude-code');
  assert.equal(toolStatus.finishedAt, toolImport.finishedAt);
  assert.equal(toolStatus.reportChars, TOOL_REPORT.length);

  // With replace: true each importer overwrites the other's report and the source follows the importer.
  const hostReplaced = await runHost(shared, { type: 'import', id: byTool.jobId, text: 'host replaced it', replace: true });
  expectImported(hostReplaced, byTool.jobId, 'host replaced it');
  assert.equal(readReportFile(shared, byTool.jobId), 'host replaced it');
  const toolReplaced = await expectOk<ImportJson>(a, 'research_import', {
    jobId: byHost.jobId,
    text: 'tool replaced it',
    replace: true,
  });
  assert.equal(toolReplaced.source, 'claude-code');
  assert.equal(toolReplaced.reportChars, 'tool replaced it'.length);
  assert.equal(readReportFile(shared, byHost.jobId), 'tool replaced it');
  const swapped = await expectOk<StatusJson>(a, 'research_status', { jobId: byTool.jobId });
  assert.equal(swapped.source, 'extension');
  assert.equal(swapped.reportChars, 'host replaced it'.length);
});
