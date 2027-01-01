import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConfigError, JobNotFound } from '../src/errors.ts';
import {
  JOB_FILE,
  JOB_ID_PATTERN,
  JOB_SCHEMA_VERSION,
  REPORT_FILE,
  createJob,
  ensureJobsRoot,
  isJobId,
  jobDir,
  jobPath,
  jobsRoot,
  listJobs,
  newJobId,
  readJob,
  readReport,
  reportPath,
  writeJob,
  writeReport,
  type JobRecord,
  type NewJobFields,
} from '../src/jobs/store.ts';

/**
 * Store unit tests: the module is exercised directly against a fresh
 * `mkdtemp` state dir per case (removed in `t.after`). Modes are asserted on
 * POSIX only; the 0500-parent case is skipped for root, who ignores modes.
 */

const POSIX = process.platform !== 'win32';
const IS_ROOT = process.getuid?.() === 0;

/** A fresh, empty state dir for one case, removed (after being made writable again) when the case ends. */
function freshStateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-store-'));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function fields(overrides: Partial<NewJobFields> = {}): NewJobFields {
  return {
    provider: 'chatgpt-app',
    mode: 'handoff',
    status: 'awaiting-user',
    brief: 'compare MCP transports',
    prompt: 'wrapped: compare MCP transports',
    appUrl: 'https://chatgpt.com/',
    ...overrides,
  };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BAD_IDS = ['../etc', '/etc/passwd', '', 'j', 'J_0000000000000000', 'j_0000000000000000x', 'j_00000000000000zz'];
const UNKNOWN_ID = 'j_0000000000000000';
const FIXED_ID = 'j_0123456789abcdef';
const FRESH_ID = 'j_fedcba9876543210';

// ---------------------------------------------------------------------------
// ids
// ---------------------------------------------------------------------------

test('newJobId matches JOB_ID_PATTERN and 100 ids are distinct', () => {
  assert.equal(JOB_SCHEMA_VERSION, 1);
  const ids = Array.from({ length: 100 }, () => newJobId());
  for (const id of ids) {
    assert.match(id, JOB_ID_PATTERN);
    assert.equal(isJobId(id), true);
  }
  assert.equal(new Set(ids).size, 100, 'ids must be distinct');
});

test('isJobId accepts only j_ plus 16 lowercase hex characters', () => {
  assert.equal(isJobId(FIXED_ID), true);
  for (const bad of BAD_IDS) assert.equal(isJobId(bad), false, JSON.stringify(bad));
  assert.equal(isJobId('j_0123456789ABCDEF'), false, 'uppercase hex is rejected');
  assert.equal(isJobId(`${FIXED_ID}\n`), false, 'a trailing newline is rejected (anchored pattern)');
});

// ---------------------------------------------------------------------------
// createJob
// ---------------------------------------------------------------------------

test('createJob writes <state>/jobs/<id>/job.json with schemaVersion 1, mode handoff, the fields and an ISO createdAt', (t) => {
  const state = freshStateDir(t);
  const before = Date.now();
  const record = createJob(state, fields());
  assert.match(record.id, JOB_ID_PATTERN);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.mode, 'handoff');
  assert.equal(record.provider, 'chatgpt-app');
  assert.equal(record.status, 'awaiting-user');
  assert.equal(record.brief, 'compare MCP transports');
  assert.equal(record.prompt, 'wrapped: compare MCP transports');
  assert.equal(record.appUrl, 'https://chatgpt.com/');
  assert.match(record.createdAt, ISO_DATE);
  const createdMs = Date.parse(record.createdAt);
  assert.ok(createdMs >= before - 1000 && createdMs <= Date.now() + 1000, `createdAt ${record.createdAt} must be now`);
  assert.equal('finishedAt' in record, false);
  assert.equal('source' in record, false);
  assert.equal('reportChars' in record, false);

  const dir = join(state, 'jobs', record.id);
  assert.equal(dir, jobDir(state, record.id));
  assert.equal(jobPath(state, record.id), join(dir, 'job.json'));
  assert.equal(reportPath(state, record.id), join(dir, 'report.md'));
  assert.equal(JOB_FILE, 'job.json');
  assert.equal(REPORT_FILE, 'report.md');
  assert.deepEqual(readdirSync(dir), ['job.json'], 'no temp file may remain');
  const onDisk = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as JobRecord;
  assert.deepEqual(onDisk, record);
  assert.ok(readFileSync(join(dir, 'job.json'), 'utf8').endsWith('}\n'), 'the record ends with a newline');
});

test('createJob makes the job dir 0700 and job.json 0600 (POSIX)', { skip: !POSIX }, (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  assert.equal(mode(join(state, 'jobs')), 0o700);
  assert.equal(mode(join(state, 'jobs', record.id)), 0o700);
  assert.equal(mode(join(state, 'jobs', record.id, 'job.json')), 0o600);
});

test('createJob creates the whole chain when the state dir does not exist yet', (t) => {
  const base = freshStateDir(t);
  const state = join(base, 'a', 'b', 'sidequest-mcp');
  assert.equal(existsSync(join(base, 'a')), false);
  const record = createJob(state, fields());
  assert.equal(existsSync(join(state, 'jobs', record.id, 'job.json')), true);
  if (POSIX) {
    assert.equal(mode(join(base, 'a')), 0o700);
    assert.equal(mode(state), 0o700);
    assert.equal(mode(join(state, 'jobs')), 0o700);
  }
  assert.deepEqual(readJob(state, record.id), record);
});

test('createJob honours an explicit createdAt and the optional fields', (t) => {
  const state = freshStateDir(t);
  const record = createJob(
    state,
    fields({ createdAt: '2026-01-02T03:04:05.000Z', status: 'done', finishedAt: '2026-01-02T04:00:00.000Z', source: 'extension', reportChars: 12 }),
  );
  assert.equal(record.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(record.finishedAt, '2026-01-02T04:00:00.000Z');
  assert.equal(record.source, 'extension');
  assert.equal(record.reportChars, 12);
  assert.deepEqual(readJob(state, record.id), record);
});

test('ensureJobsRoot is idempotent and returns the jobs root', (t) => {
  const state = freshStateDir(t);
  assert.equal(ensureJobsRoot(state), join(state, 'jobs'));
  assert.equal(ensureJobsRoot(state), join(state, 'jobs'));
  assert.equal(jobsRoot(state), join(state, 'jobs'));
  assert.deepEqual(readdirSync(join(state, 'jobs')), []);
});

// ---------------------------------------------------------------------------
// round trips
// ---------------------------------------------------------------------------

test('readJob round-trips the record; writeJob with done/finishedAt/source/reportChars round-trips', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  assert.deepEqual(readJob(state, record.id), record);

  const done: JobRecord = {
    ...record,
    status: 'done',
    finishedAt: '2026-12-25T10:00:00.000Z',
    source: 'claude-code',
    reportChars: 60000,
  };
  writeJob(state, done);
  assert.deepEqual(readJob(state, record.id), done);
  assert.notDeepEqual(readJob(state, record.id), record);
});

test('writeReport then readReport returns the exact text, including a 3-byte UTF-8 character', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  const text = '# 報告\n\n中文 and ascii, plus an emoji 🙂 and a tab\t.\n';
  writeReport(state, record.id, text);
  assert.equal(readReport(state, record.id), text);
  assert.ok(Buffer.byteLength(text, 'utf8') > text.length, 'the fixture must contain multi-byte characters');
  assert.equal(readReport(state, record.id).length, text.length, 'reportChars is measured in UTF-16 code units (text.length)');
  assert.equal(statSync(reportPath(state, record.id)).size, Buffer.byteLength(text, 'utf8'));
  if (POSIX) assert.equal(mode(reportPath(state, record.id)), 0o600);

  const cjk = '中'.repeat(20);
  writeReport(state, record.id, cjk);
  assert.equal(readReport(state, record.id), cjk);
  assert.equal(cjk.length, 20);
  assert.equal(Buffer.byteLength(cjk, 'utf8'), 60);
});

// ---------------------------------------------------------------------------
// atomicity
// ---------------------------------------------------------------------------

test('after writeJob and writeReport the job dir holds exactly job.json and report.md, no .tmp-*', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  writeJob(state, { ...record, status: 'done' });
  writeJob(state, { ...record, status: 'done', reportChars: 3 });
  writeReport(state, record.id, 'one');
  writeReport(state, record.id, 'two');
  assert.deepEqual(readdirSync(jobDir(state, record.id)).sort(), ['job.json', 'report.md']);
  assert.equal(readReport(state, record.id), 'two');
  assert.equal(readJob(state, record.id).reportChars, 3);
});

test('a planted job.json.tmp-999-1 is ignored by readJob and listJobs', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  writeFileSync(join(jobDir(state, record.id), 'job.json.tmp-999-1'), '{broken');
  assert.deepEqual(readJob(state, record.id), record);
  assert.deepEqual(listJobs(state), [record]);
  writeJob(state, { ...record, status: 'done' });
  assert.equal(readJob(state, record.id).status, 'done');
  assert.ok(readdirSync(jobDir(state, record.id)).includes('job.json.tmp-999-1'), 'the store never deletes foreign files');
});

// ---------------------------------------------------------------------------
// id validation
// ---------------------------------------------------------------------------

test('invalid ids are rejected with JobNotFound before any path is built and nothing touches the disk', (t) => {
  const state = freshStateDir(t);
  const isInvalidId = (e: unknown) =>
    e instanceof JobNotFound &&
    e.code === 'JobNotFound' &&
    e.message.includes('not a valid job id') &&
    e.fix.includes('research_start') &&
    e.fix.includes('j_');
  for (const bad of BAD_IDS) {
    const label = JSON.stringify(bad);
    assert.throws(() => jobDir(state, bad), isInvalidId, `jobDir(${label})`);
    assert.throws(() => jobPath(state, bad), isInvalidId, `jobPath(${label})`);
    assert.throws(() => reportPath(state, bad), isInvalidId, `reportPath(${label})`);
    assert.throws(() => readJob(state, bad), isInvalidId, `readJob(${label})`);
    assert.throws(() => readReport(state, bad), isInvalidId, `readReport(${label})`);
    assert.throws(() => writeReport(state, bad, 'text'), isInvalidId, `writeReport(${label})`);
    assert.throws(
      () => writeJob(state, { schemaVersion: 1, id: bad, createdAt: 'now', ...fields() }),
      isInvalidId,
      `writeJob(${label})`,
    );
  }
  assert.deepEqual(readdirSync(state), [], 'the state dir must stay untouched (not even jobs/ is created)');
});

test('the invalid id is quoted and truncated to 80 characters in the message', (t) => {
  const state = freshStateDir(t);
  const long = 'x'.repeat(200);
  assert.throws(
    () => readJob(state, long),
    (e: unknown) =>
      e instanceof JobNotFound &&
      e.message.includes(`"${'x'.repeat(80)}"`) &&
      !e.message.includes('x'.repeat(81)),
  );
  assert.throws(() => readJob(state, '../etc'), (e: unknown) => e instanceof JobNotFound && e.message.includes('"../etc"'));
});

test('an unknown but well-formed id is JobNotFound "not found" with the jobs root in the fix', (t) => {
  const state = freshStateDir(t);
  const isUnknown = (e: unknown) =>
    e instanceof JobNotFound &&
    e.message === `job ${UNKNOWN_ID} not found` &&
    e.fix.includes('research_start') &&
    e.fix.includes(join(state, 'jobs'));
  assert.throws(() => readJob(state, UNKNOWN_ID), isUnknown, 'before the jobs root exists');
  createJob(state, fields());
  assert.throws(() => readJob(state, UNKNOWN_ID), isUnknown, 'with a jobs root holding another job');
  assert.throws(() => writeReport(state, UNKNOWN_ID, 'text'), isUnknown, 'writeReport on an unknown job');
  assert.throws(
    () => writeJob(state, { schemaVersion: 1, id: UNKNOWN_ID, createdAt: 'now', ...fields() }),
    isUnknown,
    'writeJob on an unknown job',
  );
  assert.equal(existsSync(join(state, 'jobs', UNKNOWN_ID)), false, 'writes never create a job directory');
});

// ---------------------------------------------------------------------------
// id collisions
// ---------------------------------------------------------------------------

test('createJob regenerates the id on EEXIST and reports exhaustion as ConfigError', (t) => {
  const state = freshStateDir(t);
  const first = createJob(state, fields(), { newId: () => FIXED_ID });
  assert.equal(first.id, FIXED_ID);

  let calls = 0;
  const sequence = () => {
    calls += 1;
    return calls <= 2 ? FIXED_ID : FRESH_ID;
  };
  const second = createJob(state, fields({ brief: 'second' }), { newId: sequence });
  assert.equal(second.id, FRESH_ID);
  assert.equal(calls, 3, 'two collisions, then a fresh id');
  assert.deepEqual(readJob(state, FIXED_ID), first, 'the existing job is untouched');
  assert.deepEqual(readJob(state, FRESH_ID), second);

  assert.throws(
    () => createJob(state, fields(), { newId: () => FIXED_ID, maxAttempts: 2 }),
    (e: unknown) =>
      e instanceof ConfigError &&
      e.code === 'ConfigError' &&
      e.message.includes('2 attempts') &&
      e.fix.includes(join(state, 'jobs')),
  );
  assert.deepEqual(readdirSync(join(state, 'jobs')).sort(), [FIXED_ID, FRESH_ID].sort(), 'exhaustion leaves no extra dirs');
});

// ---------------------------------------------------------------------------
// unwritable state dir
// ---------------------------------------------------------------------------

test('a regular file as the state dir fails createJob with ConfigError naming the path, the code and SIDEQUEST_STATE_DIR', (t) => {
  const base = freshStateDir(t);
  const state = join(base, 'state-is-a-file');
  writeFileSync(state, 'not a directory\n');
  const isNotWritable = (e: unknown) =>
    e instanceof ConfigError &&
    e.code === 'ConfigError' &&
    e.message.includes(state) &&
    /\(E[A-Z]+\)/.test(e.message) &&
    e.fix.includes('SIDEQUEST_STATE_DIR');
  assert.throws(() => createJob(state, fields()), isNotWritable);
  assert.throws(() => ensureJobsRoot(state), isNotWritable);
  assert.throws(() => createJob(state, fields()), (e: unknown) => e instanceof ConfigError && e.message.includes('ENOTDIR'));
  assert.equal(readFileSync(state, 'utf8'), 'not a directory\n', 'the file is left alone');
});

test('a 0500 parent fails createJob with ConfigError (skipped for root)', { skip: !POSIX || IS_ROOT }, (t) => {
  const base = freshStateDir(t);
  const parent = join(base, 'readonly');
  mkdirSync(parent, { mode: 0o500 });
  const state = join(parent, 'state');
  try {
    assert.throws(
      () => createJob(state, fields()),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.message.includes(state) &&
        e.message.includes('EACCES') &&
        e.fix.includes('SIDEQUEST_STATE_DIR'),
    );
    assert.equal(existsSync(state), false);
  } finally {
    // Make the parent writable again before freshStateDir's after-hook removes it.
    chmodSync(parent, 0o700);
  }
});

// ---------------------------------------------------------------------------
// corrupt records
// ---------------------------------------------------------------------------

test('corrupt, non-object, future-schema and mismatched records are JobNotFound "unreadable record" naming the directory', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  const dir = jobDir(state, record.id);
  const isUnreadable = (e: unknown) =>
    e instanceof JobNotFound &&
    e.code === 'JobNotFound' &&
    e.message.includes('unreadable record') &&
    e.message.includes(record.id) &&
    e.message.includes(dir) &&
    e.fix.includes(join(dir, 'job.json')) &&
    e.fix.includes('research_start');

  const plant = (content: string) => writeFileSync(join(dir, 'job.json'), content);
  plant('{not json');
  assert.throws(() => readJob(state, record.id), isUnreadable, '{not json');
  plant('[]');
  assert.throws(() => readJob(state, record.id), isUnreadable, '[]');
  plant('null');
  assert.throws(() => readJob(state, record.id), isUnreadable, 'null');
  plant('"a string"');
  assert.throws(() => readJob(state, record.id), isUnreadable, 'a string');
  plant(JSON.stringify({ ...record, schemaVersion: 2 }));
  assert.throws(
    () => readJob(state, record.id),
    (e: unknown) => isUnreadable(e) && (e as Error).message.includes('schemaVersion 2'),
    'schemaVersion 2',
  );
  plant(JSON.stringify({ ...record, id: FRESH_ID }));
  assert.throws(
    () => readJob(state, record.id),
    (e: unknown) => isUnreadable(e) && (e as Error).message.includes(FRESH_ID),
    'id differs from the directory',
  );
  plant(JSON.stringify({ schemaVersion: 1, id: record.id }));
  assert.throws(
    () => readJob(state, record.id),
    (e: unknown) => isUnreadable(e) && (e as Error).message.includes('"provider"'),
    'missing fields',
  );
  plant(JSON.stringify({ ...record, reportChars: '12' }));
  assert.throws(() => readJob(state, record.id), isUnreadable, 'reportChars as a string');
  plant('');
  assert.throws(() => readJob(state, record.id), isUnreadable, 'empty file');

  assert.deepEqual(listJobs(state), [], 'a corrupt job is skipped by listJobs');
  plant(JSON.stringify(record));
  assert.deepEqual(readJob(state, record.id), record, 'a repaired record reads again (no cache)');
});

test('readReport on a job without report.md is JobNotFound naming the job and the import fix', (t) => {
  const state = freshStateDir(t);
  const record = createJob(state, fields());
  assert.throws(
    () => readReport(state, record.id),
    (e: unknown) =>
      e instanceof JobNotFound &&
      e.message.includes(record.id) &&
      e.message.includes('no report file') &&
      e.message.includes(jobDir(state, record.id)) &&
      e.fix.includes('research_import') &&
      e.fix.includes('replace: true'),
  );
});

// ---------------------------------------------------------------------------
// listJobs
// ---------------------------------------------------------------------------

test('listJobs on a missing jobs root (or a missing state dir) is []', (t) => {
  const state = freshStateDir(t);
  assert.deepEqual(listJobs(state), []);
  assert.deepEqual(listJobs(join(state, 'does', 'not', 'exist')), []);
  assert.equal(existsSync(join(state, 'jobs')), false, 'listing must not create anything');
});

test('listJobs returns exactly the readable records sorted by createdAt and skips strays', (t) => {
  const state = freshStateDir(t);
  const later = createJob(state, fields({ createdAt: '2026-12-25T12:00:00.000Z', brief: 'later' }));
  const earlier = createJob(state, fields({ createdAt: '2026-12-24T12:00:00.000Z', brief: 'earlier' }));
  const root = join(state, 'jobs');
  mkdirSync(join(root, 'notajob'));
  writeFileSync(join(root, 'notajob', 'job.json'), JSON.stringify(later));
  mkdirSync(join(root, FIXED_ID), { mode: 0o700 });
  writeFileSync(join(root, 'README.txt'), 'loose file\n');
  writeFileSync(join(root, `${FRESH_ID}`), 'a file named like a job\n');
  writeFileSync(join(jobDir(state, later.id), 'job.json.tmp-999-1'), '{');

  assert.deepEqual(listJobs(state), [earlier, later]);
  assert.deepEqual(
    readdirSync(root).sort(),
    ['README.txt', FIXED_ID, FRESH_ID, earlier.id, later.id, 'notajob'].sort(),
    'listing never removes strays',
  );
});
