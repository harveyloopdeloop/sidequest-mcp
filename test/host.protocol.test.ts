import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InvalidMessage, toToolError, type ToolErrorPayload } from '../src/errors.ts';
import {
  FRAME_PREFIX_BYTES,
  FRAME_SLACK_BYTES,
  decodePrefix,
  encodeFrame,
  encodePrefix,
  parseFrameJson,
  readFrame,
} from '../src/host/framing.ts';
import { BRIEF_PREVIEW_CHARS, HOST_REQUEST_TYPES, MAX_LIST_ROWS } from '../src/host/messages.ts';
import {
  JOB_FILE,
  REPORT_FILE,
  createJob,
  jobDir,
  readJob,
  type JobRecord,
  type NewJobFields,
} from '../src/jobs/store.ts';
import { toolJson } from './helpers/tool-text.ts';

/**
 * Host protocol suite (D031, D033 suite 1): the built `dist/host/index.js`
 * is spawned exactly as Chrome spawns it (the extension origin as the only
 * argument, a minimal PATH without `/usr/bin`, a temp HOME and
 * XDG_STATE_HOME), fed one native messaging frame on stdin and must answer
 * with exactly one frame on stdout, exit 0 and write exactly one stderr line
 * `[sidequest-mcp-host] <type|unknown>: ok|<ErrorCode> in <n> ms`, for every
 * success and every rejection. Jobs are seeded straight into the store with
 * `createJob`, so the suite needs no server process. The framing unit cases
 * drive `readFrame` with in-memory streams. Every temp dir is removed in
 * `t.after`.
 */

const DIST_HOST = fileURLToPath(new URL('../dist/host/index.js', import.meta.url));
const PACKAGE_JSON = fileURLToPath(new URL('../package.json', import.meta.url));
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const STATE_DIR_NAME = 'sidequest-mcp';
const POSIX = process.platform !== 'win32';
const LOG_LINE = /^\[sidequest-mcp-host\] (list|prompt|import|status|unknown): (ok|[A-Za-z]+) in \d+ ms$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DEFAULT_MAX_FRAME = 2 * 1024 * 1024 + FRAME_SLACK_BYTES;
const UNKNOWN_ID = 'j_0000000000000000';
const BRIEF = 'Compare the MCP stdio and streamable HTTP transports for a local tool server.';
const PROMPT = `Use Deep Research in ChatGPT to research the brief below.\n\n## Brief\n\n${BRIEF}\n`;
const APP_URL = 'https://chatgpt.com/';

// ---------------------------------------------------------------------------
// Wire helpers: an independent encoder (native byte order from node:os) so the
// protocol cases do not trust the module under test for the frames they send.
// ---------------------------------------------------------------------------

function prefix(length: number): Buffer {
  const head = Buffer.alloc(4);
  if (endianness() === 'LE') head.writeUInt32LE(length, 0);
  else head.writeUInt32BE(length, 0);
  return head;
}

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  return Buffer.concat([prefix(body.length), body]);
}

function rawFrame(body: Buffer): Buffer {
  return Buffer.concat([prefix(body.length), body]);
}

function decodeLength(head: Buffer): number {
  return endianness() === 'LE' ? head.readUInt32LE(0) : head.readUInt32BE(0);
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

interface HostRun {
  code: number | null;
  /** The decoded single reply frame. */
  reply: Record<string, unknown>;
  stdout: Buffer;
  stderr: string;
}

interface Home {
  tmp: string;
  stateDir: string;
}

/** A fresh HOME / XDG_STATE_HOME for one case, removed when the case ends. */
function freshHome(t: TestContext): Home {
  const tmp = mkdtempSync(join(tmpdir(), 'sidequest-host-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  return { tmp, stateDir: join(tmp, STATE_DIR_NAME) };
}

/**
 * Spawn the built host as Chrome does (`node dist/host/index.js <origin>`),
 * write `input` to stdin, close it and collect everything. Asserts the two
 * invariants every case shares: exit 0 and exactly one frame on stdout
 * (`4 + length === stdout.length`). A stdin EPIPE is expected when the host
 * replies before consuming the input (oversized prefix, config error).
 */
function runHost(input: Buffer, env: Record<string, string> = {}, args: string[] = [ORIGIN]): Promise<HostRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_HOST, ...args], {
      env: { PATH: '/bin', ...env },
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
        const stdout = Buffer.concat(out);
        const stderr = Buffer.concat(err).toString('utf8');
        assert.equal(code, 0, `host must exit 0; stderr: ${stderr}`);
        assert.ok(stdout.length >= FRAME_PREFIX_BYTES, `stdout must carry a frame; got ${stdout.length} bytes`);
        const length = decodeLength(stdout);
        assert.equal(FRAME_PREFIX_BYTES + length, stdout.length, 'exactly one frame and nothing else on stdout');
        const reply = JSON.parse(stdout.subarray(FRAME_PREFIX_BYTES).toString('utf8')) as Record<string, unknown>;
        resolve({ code, reply, stdout, stderr });
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin.end(input);
  });
}

/** The host under a fresh home: HOME and XDG_STATE_HOME at `home.tmp` unless `env` overrides them. */
function runAt(home: Home, input: Buffer, env: Record<string, string> = {}): Promise<HostRun> {
  return runHost(input, { HOME: home.tmp, XDG_STATE_HOME: home.tmp, ...env });
}

/** Exactly one stderr line, of the pinned shape, naming `type` and `outcome`. */
function expectLog(run: HostRun, type: string, outcome: string): void {
  const lines = run.stderr.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 1, `exactly one stderr line, got: ${JSON.stringify(run.stderr)}`);
  const match = lines[0].match(LOG_LINE);
  assert.ok(match, `stderr line must match ${LOG_LINE}, got ${JSON.stringify(lines[0])}`);
  assert.equal(match[1], type);
  assert.equal(match[2], outcome);
}

/** An error reply with `code`, a message and a non-empty fix. */
function expectError(run: HostRun, code: string): { message: string; fix: string } {
  assert.equal(run.reply.ok, false, `expected an error reply, got ${JSON.stringify(run.reply)}`);
  assert.equal(run.reply.error, code);
  assert.equal(typeof run.reply.message, 'string');
  assert.equal(typeof run.reply.fix, 'string');
  assert.ok((run.reply.fix as string).length > 0, 'fix must not be empty');
  assert.deepEqual(Object.keys(run.reply).sort(), ['error', 'fix', 'message', 'ok']);
  return { message: run.reply.message as string, fix: run.reply.fix as string };
}

function fields(overrides: Partial<NewJobFields> = {}): NewJobFields {
  return {
    provider: 'chatgpt-app',
    mode: 'handoff',
    status: 'awaiting-user',
    brief: BRIEF,
    prompt: PROMPT,
    appUrl: APP_URL,
    ...overrides,
  };
}

function seed(stateDir: string, overrides: Partial<NewJobFields> = {}): JobRecord {
  return createJob(stateDir, fields(overrides));
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

/** A 30 000-character report with a non-ASCII line (multi-byte and astral characters). */
function bigReport(): string {
  const head = '# Report\n\nRésumé — 日本語 ✓ emoji 🚀\n\n';
  return head + 'r'.repeat(30_000 - head.length);
}

// ---------------------------------------------------------------------------
// Built artefact
// ---------------------------------------------------------------------------

test('dist/host/index.js exists, starts with the node shebang and spawns nothing', () => {
  const text = readFileSync(DIST_HOST, 'utf8');
  assert.equal(text.split('\n')[0], '#!/usr/bin/env node');
  for (const name of ['framing.js', 'messages.js']) {
    assert.ok(existsSync(join(DIST_HOST, '..', name)), `dist/host/${name} must be built`);
  }
  for (const file of ['index.js', 'framing.js', 'messages.js']) {
    const built = readFileSync(join(DIST_HOST, '..', file), 'utf8');
    assert.doesNotMatch(built, /child_process/, `dist/host/${file} must not import child_process`);
    assert.doesNotMatch(built, /\bspawn\(/, `dist/host/${file} must not spawn`);
  }
});

// ---------------------------------------------------------------------------
// Framing unit cases (in-memory streams)
// ---------------------------------------------------------------------------

test('encodeFrame writes a native-endian length prefix followed by the UTF-8 JSON body', () => {
  const value = { type: 'prompt', id: UNKNOWN_ID, note: 'café' };
  const encoded = encodeFrame(value);
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  assert.equal(decodeLength(encoded), body.length);
  assert.equal(decodePrefix(encoded), body.length);
  assert.deepEqual(encoded.subarray(FRAME_PREFIX_BYTES), body);
  assert.deepEqual(encoded, frame(value), 'matches the independent encoder');
  assert.deepEqual(encodePrefix(258), prefix(258));
  assert.equal(FRAME_SLACK_BYTES, 1024 * 1024);
});

test('readFrame returns a short frame delivered in one chunk and parseFrameJson decodes it', async () => {
  const value = { type: 'list' };
  const result = await readFrame(Readable.from([frame(value)]), DEFAULT_MAX_FRAME);
  assert.equal(result.kind, 'frame');
  if (result.kind !== 'frame') return;
  assert.deepEqual(parseFrameJson(result.bytes), value);
});

test('readFrame assembles an exact-size frame split across two chunks (inside the prefix and inside the body)', async () => {
  const value = { type: 'import', id: UNKNOWN_ID, text: 'x'.repeat(5000) };
  const encoded = frame(value);
  for (const cut of [1, 3, FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + 1, 2000, encoded.length - 1]) {
    const result = await readFrame(Readable.from([encoded.subarray(0, cut), encoded.subarray(cut)]), DEFAULT_MAX_FRAME);
    assert.equal(result.kind, 'frame', `cut at ${cut}`);
    if (result.kind !== 'frame') return;
    assert.equal(result.bytes.length, encoded.length - FRAME_PREFIX_BYTES, `cut at ${cut}`);
    assert.deepEqual(parseFrameJson(result.bytes), value, `cut at ${cut}`);
  }
});

test('readFrame returns only the first frame and stops consuming the stream', async () => {
  const first = frame({ type: 'status' });
  const second = frame({ type: 'list' });
  const stream = Readable.from([Buffer.concat([first, second])]);
  const result = await readFrame(stream, DEFAULT_MAX_FRAME);
  assert.equal(result.kind, 'frame');
  if (result.kind !== 'frame') return;
  assert.deepEqual(parseFrameJson(result.bytes), { type: 'status' });
  assert.equal(stream.destroyed, true, 'the iterator is closed after the first frame');
});

test('readFrame refuses an oversized length prefix without pulling the body', async () => {
  const chunks = [prefix(5_000_000), Buffer.alloc(16)];
  let pulled = 0;
  const stream = new Readable({
    highWaterMark: 0,
    read() {
      const next = chunks.shift();
      pulled += 1;
      this.push(next ?? null);
    },
  });
  const result = await readFrame(stream, 4_999_999);
  assert.deepEqual(result, { kind: 'oversized', length: 5_000_000 });
  assert.equal(pulled, 1, 'only the prefix chunk was requested');
  assert.equal(stream.destroyed, true);
});

test('readFrame accepts a body of exactly maxBytes and refuses maxBytes + 1', async () => {
  const limit = 64;
  const exact = rawFrame(Buffer.alloc(limit, 0x20));
  const over = rawFrame(Buffer.alloc(limit + 1, 0x20));
  const accepted = await readFrame(Readable.from([exact]), limit);
  assert.equal(accepted.kind, 'frame');
  assert.deepEqual(await readFrame(Readable.from([over]), limit), { kind: 'oversized', length: limit + 1 });
});

test('readFrame reports a stream that ends before the frame is complete', async () => {
  assert.deepEqual(await readFrame(Readable.from([prefix(9), Buffer.from('ab')]), DEFAULT_MAX_FRAME), {
    kind: 'truncated',
    received: 6,
  });
  assert.deepEqual(await readFrame(Readable.from([Buffer.from([1, 2])]), DEFAULT_MAX_FRAME), {
    kind: 'truncated',
    received: 2,
  });
  assert.deepEqual(await readFrame(Readable.from([]), DEFAULT_MAX_FRAME), { kind: 'truncated', received: 0 });
});

test('parseFrameJson refuses invalid UTF-8 and invalid JSON with InvalidMessage naming the expected shape', () => {
  for (const bytes of [Buffer.from([0xff, 0xfe]), Buffer.from([0x22, 0xc3, 0x28, 0x22])]) {
    assert.throws(parseFrameJson.bind(null, bytes), (err: unknown) => {
      assert.ok(err instanceof InvalidMessage);
      assert.equal(err.code, 'InvalidMessage');
      assert.match(err.message, /not valid UTF-8/);
      assert.equal(err.fix, 'send a UTF-8 JSON object with a "type" field');
      return true;
    });
  }
  assert.throws(parseFrameJson.bind(null, Buffer.from('{"type":', 'utf8')), (err: unknown) => {
    assert.ok(err instanceof InvalidMessage);
    assert.match(err.message, /not valid JSON/);
    assert.equal(err.fix, 'send a UTF-8 JSON object with a "type" field');
    return true;
  });
  assert.deepEqual(parseFrameJson(Buffer.from('{"type":"status"}', 'utf8')), { type: 'status' });
});

// ---------------------------------------------------------------------------
// Protocol cases against the built host: list
// ---------------------------------------------------------------------------

test('list with no jobs replies empty rows, truncated false and the resolved stateDir', async (t) => {
  const home = freshHome(t);
  const run = await runAt(home, frame({ type: 'list' }));
  assert.deepEqual(run.reply, { ok: true, jobs: [], truncated: false, stateDir: home.stateDir });
  expectLog(run, 'list', 'ok');
  assert.equal(existsSync(home.stateDir), false, 'list creates nothing');
});

test('list with one awaiting-user job carries exactly id, provider, appUrl, createdAt and a 100-char briefPreview', async (t) => {
  const home = freshHome(t);
  const longBrief = 'b'.repeat(300);
  const record = seed(home.stateDir, { brief: longBrief });
  const run = await runAt(home, frame({ type: 'list' }));
  assert.deepEqual(run.reply, {
    ok: true,
    jobs: [
      {
        id: record.id,
        provider: 'chatgpt-app',
        appUrl: APP_URL,
        createdAt: record.createdAt,
        briefPreview: longBrief.slice(0, BRIEF_PREVIEW_CHARS),
      },
    ],
    truncated: false,
    stateDir: home.stateDir,
  });
  const row = (run.reply.jobs as Array<Record<string, unknown>>)[0];
  assert.deepEqual(Object.keys(row).sort(), ['appUrl', 'briefPreview', 'createdAt', 'id', 'provider']);
  assert.equal((row.briefPreview as string).length, 100);
  assert.ok(!('prompt' in row) && !('brief' in row) && !('report' in row));
  assert.ok(!run.stdout.toString('utf8').includes(PROMPT.slice(0, 40)), 'the prompt never travels in a list reply');
  expectLog(run, 'list', 'ok');
});

test('list excludes done jobs', async (t) => {
  const home = freshHome(t);
  const waiting = seed(home.stateDir);
  const done = seed(home.stateDir, {
    status: 'done',
    finishedAt: '2026-01-02T00:00:00.000Z',
    source: 'claude-code',
    reportChars: 12,
  });
  const run = await runAt(home, frame({ type: 'list' }));
  const ids = (run.reply.jobs as Array<{ id: string }>).map((row) => row.id);
  assert.deepEqual(ids, [waiting.id]);
  assert.ok(!ids.includes(done.id));
  expectLog(run, 'list', 'ok');
});

test('list orders three jobs newest first (createdAt descending, then id ascending)', async (t) => {
  const home = freshHome(t);
  const oldest = seed(home.stateDir, { createdAt: '2026-01-01T00:00:00.000Z' });
  const newest = seed(home.stateDir, { createdAt: '2026-01-03T00:00:00.000Z' });
  const middle = seed(home.stateDir, { createdAt: '2026-01-02T00:00:00.000Z' });
  const tieA = seed(home.stateDir, { createdAt: '2026-01-02T00:00:00.000Z' });
  const run = await runAt(home, frame({ type: 'list' }));
  const ids = (run.reply.jobs as Array<{ id: string }>).map((row) => row.id);
  const ties = [middle.id, tieA.id].sort();
  assert.deepEqual(ids, [newest.id, ...ties, oldest.id]);
  assert.equal(run.reply.truncated, false);
  expectLog(run, 'list', 'ok');
});

test('list caps the rows at MAX_LIST_ROWS newest and flags truncated', async (t) => {
  const home = freshHome(t);
  assert.equal(MAX_LIST_ROWS, 200);
  const total = MAX_LIST_ROWS + 3;
  const ids: string[] = [];
  for (let i = 0; i < total; i++) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString();
    ids.push(seed(home.stateDir, { createdAt: stamp, brief: `brief ${i}` }).id);
  }
  const run = await runAt(home, frame({ type: 'list' }));
  const rows = run.reply.jobs as Array<{ id: string }>;
  assert.equal(rows.length, MAX_LIST_ROWS);
  assert.equal(run.reply.truncated, true);
  assert.deepEqual(
    rows.map((row) => row.id),
    ids.slice(3).reverse(),
    'the three oldest are the ones dropped',
  );
  expectLog(run, 'list', 'ok');
});

// ---------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------

test('prompt returns the stored prompt, appUrl, provider and createdAt', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const run = await runAt(home, frame({ type: 'prompt', id: record.id }));
  assert.deepEqual(run.reply, {
    ok: true,
    id: record.id,
    provider: 'chatgpt-app',
    prompt: PROMPT,
    appUrl: APP_URL,
    createdAt: record.createdAt,
  });
  expectLog(run, 'prompt', 'ok');
});

test('prompt with an unknown id is JobNotFound with a fix', async (t) => {
  const home = freshHome(t);
  seed(home.stateDir);
  const run = await runAt(home, frame({ type: 'prompt', id: UNKNOWN_ID }));
  const { message } = expectError(run, 'JobNotFound');
  assert.ok(message.includes(UNKNOWN_ID));
  expectLog(run, 'prompt', 'JobNotFound');
});

test('prompt with a malformed id is JobNotFound before any path is built', async (t) => {
  const home = freshHome(t);
  for (const bad of ['../etc', '/etc/passwd', '', 'J_0000000000000000', 'j_00000000000000zz']) {
    const run = await runAt(home, frame({ type: 'prompt', id: bad }));
    const { message, fix } = expectError(run, 'JobNotFound');
    assert.match(message, /not a valid job id/);
    assert.match(fix, /j_ followed by 16 hex/);
    expectLog(run, 'prompt', 'JobNotFound');
  }
  assert.equal(existsSync(home.stateDir), false);
  assert.equal(existsSync(join(home.tmp, 'etc')), false);
});

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

test('import writes the report byte for byte and marks the job done with source extension', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const text = bigReport();
  assert.equal(text.length, 30_000);
  const run = await runAt(home, frame({ type: 'import', id: record.id, text }));
  assert.equal(run.reply.ok, true, JSON.stringify(run.reply));
  const finishedAt = run.reply.finishedAt as string;
  assert.match(finishedAt, ISO_DATE);
  assert.deepEqual(run.reply, {
    ok: true,
    id: record.id,
    provider: 'chatgpt-app',
    status: 'done',
    finishedAt,
    reportChars: 30_000,
    source: 'extension',
    bytes: Buffer.byteLength(text, 'utf8'),
  });
  assert.ok((run.reply.bytes as number) > 30_000, 'the non-ASCII line makes bytes exceed chars');
  expectLog(run, 'import', 'ok');

  const dir = jobDir(home.stateDir, record.id);
  assert.deepEqual(readFileSync(join(dir, REPORT_FILE)), Buffer.from(text, 'utf8'));
  const stored = readJob(home.stateDir, record.id);
  assert.deepEqual(stored, {
    ...record,
    status: 'done',
    finishedAt,
    source: 'extension',
    reportChars: 30_000,
  });
  const raw = JSON.parse(readFileSync(join(dir, JOB_FILE), 'utf8')) as Record<string, unknown>;
  assert.equal(raw.brief, BRIEF);
  assert.equal(raw.prompt, PROMPT);
  if (POSIX) {
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(join(dir, JOB_FILE)), 0o600);
    assert.equal(mode(join(dir, REPORT_FILE)), 0o600);
  }
  assert.ok(!run.stdout.toString('utf8').includes('Résumé'), 'the report text never travels back in the reply');
});

test('import into a done job without replace is ImportRejected and leaves job.json and report.md byte-identical', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const first = await runAt(home, frame({ type: 'import', id: record.id, text: '# first\n' }));
  assert.equal(first.reply.ok, true);
  expectLog(first, 'import', 'ok');
  const dir = jobDir(home.stateDir, record.id);
  const jobBefore = readFileSync(join(dir, JOB_FILE));
  const reportBefore = readFileSync(join(dir, REPORT_FILE));

  const run = await runAt(home, frame({ type: 'import', id: record.id, text: '# second\n' }));
  const { message, fix } = expectError(run, 'ImportRejected');
  assert.equal(message, `job ${record.id} is already done`);
  assert.ok(fix.includes('replace: true') && fix.includes('research_start'), fix);
  expectLog(run, 'import', 'ImportRejected');
  assert.deepEqual(readFileSync(join(dir, JOB_FILE)), jobBefore);
  assert.deepEqual(readFileSync(join(dir, REPORT_FILE)), reportBefore);

  const again = await runAt(home, frame({ type: 'import', id: record.id, text: '# second\n', replace: false }));
  expectError(again, 'ImportRejected');
  expectLog(again, 'import', 'ImportRejected');
  assert.deepEqual(readFileSync(join(dir, REPORT_FILE)), reportBefore);
});

test('import into a done job with replace: true overwrites the report and the record', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir, {
    status: 'done',
    finishedAt: '2026-01-02T00:00:00.000Z',
    source: 'claude-code',
    reportChars: 3,
  });
  const dir = jobDir(home.stateDir, record.id);
  const run = await runAt(home, frame({ type: 'import', id: record.id, text: '# replaced\n', replace: true }));
  assert.equal(run.reply.ok, true, JSON.stringify(run.reply));
  assert.equal(run.reply.reportChars, '# replaced\n'.length);
  assert.equal(run.reply.source, 'extension');
  expectLog(run, 'import', 'ok');
  assert.equal(readFileSync(join(dir, REPORT_FILE), 'utf8'), '# replaced\n');
  const stored = readJob(home.stateDir, record.id);
  assert.equal(stored.status, 'done');
  assert.equal(stored.source, 'extension');
  assert.equal(stored.reportChars, '# replaced\n'.length);
  assert.notEqual(stored.finishedAt, '2026-01-02T00:00:00.000Z');
});

test('import with empty or whitespace text is ImportRejected and the job stays awaiting-user without a report', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const dir = jobDir(home.stateDir, record.id);
  const before = readFileSync(join(dir, JOB_FILE));
  for (const text of ['', '   \n\t \r\n']) {
    const run = await runAt(home, frame({ type: 'import', id: record.id, text }));
    const { message } = expectError(run, 'ImportRejected');
    assert.equal(message, 'report text is empty');
    expectLog(run, 'import', 'ImportRejected');
  }
  assert.deepEqual(readFileSync(join(dir, JOB_FILE)), before);
  assert.equal(existsSync(join(dir, REPORT_FILE)), false);
  assert.equal(readJob(home.stateDir, record.id).status, 'awaiting-user');
});

test('import over SIDEQUEST_IMPORT_MAX_BYTES is ImportRejected naming the cap; exactly the cap is accepted', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const env = { SIDEQUEST_IMPORT_MAX_BYTES: '1000' };
  const over = await runAt(home, frame({ type: 'import', id: record.id, text: 'a'.repeat(1001) }), env);
  const { message, fix } = expectError(over, 'ImportRejected');
  assert.ok(message.includes('1001 bytes') && message.includes('SIDEQUEST_IMPORT_MAX_BYTES'), message);
  assert.ok(fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'), fix);
  expectLog(over, 'import', 'ImportRejected');
  assert.equal(existsSync(join(jobDir(home.stateDir, record.id), REPORT_FILE)), false);

  const exact = await runAt(home, frame({ type: 'import', id: record.id, text: 'a'.repeat(1000) }), env);
  assert.equal(exact.reply.ok, true, JSON.stringify(exact.reply));
  assert.equal(exact.reply.bytes, 1000);
  expectLog(exact, 'import', 'ok');
});

test('import with an unknown or malformed id is JobNotFound and writes nothing', async (t) => {
  const home = freshHome(t);
  seed(home.stateDir);
  const unknown = await runAt(home, frame({ type: 'import', id: UNKNOWN_ID, text: '# r\n' }));
  expectError(unknown, 'JobNotFound');
  expectLog(unknown, 'import', 'JobNotFound');
  assert.equal(existsSync(join(home.stateDir, 'jobs', UNKNOWN_ID)), false);

  const malformed = await runAt(home, frame({ type: 'import', id: '../../escape', text: '# r\n' }));
  const { message } = expectError(malformed, 'JobNotFound');
  assert.match(message, /not a valid job id/);
  expectLog(malformed, 'import', 'JobNotFound');
  assert.equal(existsSync(join(home.tmp, 'escape')), false);
  assert.equal(existsSync(join(home.stateDir, 'escape')), false);
});

// ---------------------------------------------------------------------------
// Malformed frames and requests
// ---------------------------------------------------------------------------

test('a non-JSON frame is InvalidMessage logged as unknown', async (t) => {
  const home = freshHome(t);
  const run = await runAt(home, rawFrame(Buffer.from('not json at all', 'utf8')));
  const { message, fix } = expectError(run, 'InvalidMessage');
  assert.match(message, /not valid JSON/);
  assert.equal(fix, 'send a UTF-8 JSON object with a "type" field');
  expectLog(run, 'unknown', 'InvalidMessage');
});

test('an invalid UTF-8 frame is InvalidMessage logged as unknown', async (t) => {
  const home = freshHome(t);
  const run = await runAt(home, rawFrame(Buffer.from([0x7b, 0xff, 0xfe, 0x7d])));
  const { message } = expectError(run, 'InvalidMessage');
  assert.match(message, /not valid UTF-8/);
  expectLog(run, 'unknown', 'InvalidMessage');
});

test('an unknown type is InvalidMessage whose message names type and whose fix lists the four types', async (t) => {
  const home = freshHome(t);
  for (const value of [{ type: 'nope' }, {}, { type: 7 }, 'list', null, [], 42]) {
    const run = await runAt(home, frame(value));
    const { message, fix } = expectError(run, 'InvalidMessage');
    assert.ok(message.includes('type') || message.includes('expected object'), message);
    for (const type of HOST_REQUEST_TYPES) assert.ok(fix.includes(`"${type}"`), `${fix} must list ${type}`);
    expectLog(run, 'unknown', 'InvalidMessage');
  }
});

test('a request missing a field or with a wrong type is InvalidMessage naming the field, logged under its type', async (t) => {
  const home = freshHome(t);
  const cases: Array<[unknown, string, string]> = [
    [{ type: 'prompt' }, 'id', 'prompt'],
    [{ type: 'prompt', id: 5 }, 'id', 'prompt'],
    [{ type: 'import', id: UNKNOWN_ID }, 'text', 'import'],
    [{ type: 'import', id: UNKNOWN_ID, text: 'x', replace: 'yes' }, 'replace', 'import'],
  ];
  for (const [value, field, type] of cases) {
    const run = await runAt(home, frame(value));
    const { message } = expectError(run, 'InvalidMessage');
    assert.ok(message.includes(`field "${field}"`), `${message} must name ${field}`);
    expectLog(run, type, 'InvalidMessage');
  }
});

test('a request with an extra field is InvalidMessage naming the field', async (t) => {
  const home = freshHome(t);
  const record = seed(home.stateDir);
  const cases: Array<[unknown, string, string]> = [
    [{ type: 'list', extra: 1 }, 'extra', 'list'],
    [{ type: 'status', id: record.id }, 'id', 'status'],
    [{ type: 'prompt', id: record.id, text: 'no' }, 'text', 'prompt'],
    [{ type: 'import', id: record.id, text: '# r\n', path: '/tmp/x.md' }, 'path', 'import'],
  ];
  for (const [value, field, type] of cases) {
    const run = await runAt(home, frame(value));
    const { message } = expectError(run, 'InvalidMessage');
    assert.ok(message.includes(`unknown field "${field}"`), message);
    expectLog(run, type, 'InvalidMessage');
  }
  assert.equal(readJob(home.stateDir, record.id).status, 'awaiting-user', 'the rejected import wrote nothing');
});

test('an oversized length prefix (100 MB claimed, nothing sent) is InvalidMessage naming the limit, without hanging', async (t) => {
  const home = freshHome(t);
  const run = await runAt(home, prefix(100 * 1024 * 1024));
  const { message, fix } = expectError(run, 'InvalidMessage');
  assert.equal(message, `frame of ${100 * 1024 * 1024} bytes exceeds the ${DEFAULT_MAX_FRAME}-byte limit`);
  assert.equal(fix, 'split the report or raise importMaxBytes');
  expectLog(run, 'unknown', 'InvalidMessage');

  const lowered = await runAt(home, prefix(1000 + FRAME_SLACK_BYTES + 1), { SIDEQUEST_IMPORT_MAX_BYTES: '1000' });
  const low = expectError(lowered, 'InvalidMessage');
  assert.ok(low.message.includes(`${1000 + FRAME_SLACK_BYTES}-byte limit`), low.message);
  expectLog(lowered, 'unknown', 'InvalidMessage');
});

test('empty stdin and a truncated frame are InvalidMessage naming the bytes received', async (t) => {
  const home = freshHome(t);
  const empty = await runAt(home, Buffer.alloc(0));
  const none = expectError(empty, 'InvalidMessage');
  assert.equal(none.message, 'stdin closed after 0 bytes before a complete frame');
  expectLog(empty, 'unknown', 'InvalidMessage');

  const cut = await runAt(home, Buffer.concat([prefix(40), Buffer.from('{"type":"li', 'utf8')]));
  const some = expectError(cut, 'InvalidMessage');
  assert.equal(some.message, 'stdin closed after 15 bytes before a complete frame');
  expectLog(cut, 'unknown', 'InvalidMessage');
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('HOME and XDG_STATE_HOME empty: list is a ConfigError whose fix names SIDEQUEST_STATE_DIR', async (t) => {
  const home = freshHome(t);
  const run = await runAt(home, frame({ type: 'list' }), { HOME: '', XDG_STATE_HOME: '' });
  const { message, fix } = expectError(run, 'ConfigError');
  assert.match(message, /no state directory/);
  assert.ok(fix.includes('SIDEQUEST_STATE_DIR'), fix);
  expectLog(run, 'list', 'ConfigError');
  const prompt = await runAt(home, frame({ type: 'prompt', id: UNKNOWN_ID }), { HOME: '', XDG_STATE_HOME: '' });
  expectError(prompt, 'ConfigError');
  expectLog(prompt, 'prompt', 'ConfigError');
});

test('a ConfigError from loadConfig is replied before stdin is read (logged as unknown)', async (t) => {
  const home = freshHome(t);
  seed(home.stateDir);
  const run = await runAt(home, frame({ type: 'list' }), { SIDEQUEST_IMPORT_MAX_BYTES: 'abc' });
  const { message, fix } = expectError(run, 'ConfigError');
  assert.ok(message.includes('SIDEQUEST_IMPORT_MAX_BYTES'), message);
  assert.ok(fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'), fix);
  expectLog(run, 'unknown', 'ConfigError');
});

test('SIDEQUEST_STATE_DIR moves the store', async (t) => {
  const home = freshHome(t);
  const elsewhere = join(home.tmp, 'elsewhere', 'state');
  const record = seed(elsewhere);
  seed(home.stateDir, { brief: 'decoy in the default dir' });
  const env = { SIDEQUEST_STATE_DIR: elsewhere };
  const run = await runAt(home, frame({ type: 'list' }), env);
  assert.equal(run.reply.stateDir, elsewhere);
  assert.deepEqual(
    (run.reply.jobs as Array<{ id: string }>).map((row) => row.id),
    [record.id],
  );
  expectLog(run, 'list', 'ok');
  const imported = await runAt(home, frame({ type: 'import', id: record.id, text: '# moved\n' }), env);
  assert.equal(imported.reply.ok, true, JSON.stringify(imported.reply));
  assert.equal(readFileSync(join(jobDir(elsewhere, record.id), REPORT_FILE), 'utf8'), '# moved\n');
  assert.equal(existsSync(join(jobDir(home.stateDir, record.id), REPORT_FILE)), false);
});

test('status replies the package name and version, the resolved stateDir and the config file path', async (t) => {
  const home = freshHome(t);
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as { name: string; version: string };
  const run = await runAt(home, frame({ type: 'status' }));
  assert.deepEqual(run.reply, {
    ok: true,
    name: 'sidequest-mcp',
    version: pkg.version,
    stateDir: home.stateDir,
    configFile: join(home.tmp, '.config', STATE_DIR_NAME, 'config.json'),
  });
  assert.equal(pkg.name, 'sidequest-mcp');
  expectLog(run, 'status', 'ok');
  assert.equal(existsSync(home.stateDir), false, 'status touches no store');

  const bare = await runAt(home, frame({ type: 'status' }), { HOME: '', XDG_STATE_HOME: '' });
  assert.deepEqual(bare.reply, { ok: true, name: 'sidequest-mcp', version: pkg.version, stateDir: null, configFile: null });
  expectLog(bare, 'status', 'ok');
});

test('the origin argument Chrome passes is ignored, with or without it', async (t) => {
  const home = freshHome(t);
  const env = { HOME: home.tmp, XDG_STATE_HOME: home.tmp };
  const expected = { ok: true, jobs: [], truncated: false, stateDir: home.stateDir };
  for (const args of [[ORIGIN], [], ['chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/', '--extra']]) {
    const run = await runHost(frame({ type: 'list' }), env, args);
    assert.deepEqual(run.reply, expected, `args ${JSON.stringify(args)}`);
    expectLog(run, 'list', 'ok');
  }
});

test('the host error vocabulary is the server vocabulary: an InvalidMessage through toToolError keeps code, message and fix', () => {
  const err = new InvalidMessage('frame is not valid JSON: x', 'send a UTF-8 JSON object with a "type" field');
  assert.deepEqual(toolJson<ToolErrorPayload>(toToolError(err)), {
    ok: false,
    error: 'InvalidMessage',
    message: 'frame is not valid JSON: x',
    fix: 'send a UTF-8 JSON object with a "type" field',
  });
});
