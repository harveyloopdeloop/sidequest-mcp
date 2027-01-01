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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import { ConfigError, ImportRejected } from '../src/errors.ts';
import { IMPORT_EXTENSIONS, resolveImportPath, validateImport } from '../src/jobs/import.ts';
import { jobDir, jobPath, type JobRecord } from '../src/jobs/store.ts';
import {
  HANDOFF_APPS,
  HANDOFF_MODE,
  HANDOFF_SOURCE,
  handoffApp,
  handoffProvider,
  wrapHandoffPrompt,
  type HandoffApp,
} from '../src/providers/handoff.ts';
import type { ProviderContext, ResearchCapability } from '../src/providers/types.ts';
import { NO_CLIPBOARD_PATH } from './helpers/client.ts';

/**
 * Module-level tests of the handoff research path (D021: imported directly,
 * no server). One fresh state dir per case; the clipboard is disabled and the
 * PATH has no `/usr/bin`, so the developer's clipboard is never touched even
 * if the disabled check regressed. Import validation is exercised both
 * through `validateImport` and through the provider's `import`.
 */

const IS_ROOT = process.getuid?.() === 0;
const BRIEF = 'Compare three note-taking apps.\nFocus on offline sync.';

/** A fresh scratch directory per case, removed when the case ends. */
function scratch(t: TestContext, prefix = 'sidequest-handoff-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(stateDir: string | undefined, overrides: Partial<Config> = {}, env: NodeJS.ProcessEnv = {}): ProviderContext {
  return {
    config: { ...DEFAULT_CONFIG, binDirs: [], healthTimeoutMs: 300, stateDir, clipboard: false, ...overrides },
    env: { PATH: NO_CLIPBOARD_PATH, ...env },
  };
}

function research(app: HandoffApp): ResearchCapability {
  const provider = handoffProvider(app);
  assert.ok(provider.research, `${app.id} must have research`);
  return provider.research;
}

function readRecord(stateDir: string, jobId: string): JobRecord {
  return JSON.parse(readFileSync(jobPath(stateDir, jobId), 'utf8')) as JobRecord;
}

/** Matcher for an ImportRejected whose message contains every fragment and whose fix is non-empty. */
function rejected(...fragments: string[]): (e: unknown) => boolean {
  return (e: unknown) => {
    assert.ok(e instanceof ImportRejected, `expected ImportRejected, got ${String(e)}`);
    assert.equal(e.code, 'ImportRejected');
    assert.ok(e.fix.length > 0, 'fix must be non-empty');
    for (const fragment of fragments) {
      assert.ok(e.message.includes(fragment), `message ${JSON.stringify(e.message)} must contain ${JSON.stringify(fragment)}`);
    }
    return true;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CHATGPT = handoffApp('chatgpt-app');

// ---------------------------------------------------------------------------
// HANDOFF_APPS and the prompt frame
// ---------------------------------------------------------------------------

test('HANDOFF_APPS: the three apps with their ids, displayNames, app names, features and plain URLs', () => {
  assert.deepEqual(HANDOFF_APPS, [
    {
      id: 'chatgpt-app',
      displayName: 'ChatGPT app (Deep Research by handoff)',
      appName: 'ChatGPT',
      featureName: 'Deep Research',
      appUrl: 'https://chatgpt.com/',
    },
    {
      id: 'gemini-app',
      displayName: 'Gemini app (Deep Research by handoff)',
      appName: 'Gemini',
      featureName: 'Deep Research',
      appUrl: 'https://gemini.google.com/app',
    },
    {
      id: 'claude-app',
      displayName: 'Claude app (Research by handoff)',
      appName: 'Claude',
      featureName: 'Research',
      appUrl: 'https://claude.ai/new',
    },
  ]);
  assert.equal(HANDOFF_SOURCE, 'claude-code');
  assert.equal(HANDOFF_MODE, 'handoff');
  for (const app of HANDOFF_APPS) assert.equal(handoffApp(app.id), app);
  assert.throws(() => handoffApp('nope'), /no handoff app with id "nope"/);
});

test('handoffProvider: id, displayName, auth handoff, ready (handoff) health, research and no ask', async () => {
  for (const app of HANDOFF_APPS) {
    const provider = handoffProvider(app);
    assert.equal(provider.id, app.id);
    assert.equal(provider.displayName, app.displayName);
    assert.equal(provider.auth, 'handoff');
    assert.equal(provider.ask, undefined);
    assert.deepEqual(await provider.healthcheck(ctx(undefined)), { ok: true, line: 'ready (handoff)' });
    assert.ok(provider.research);
  }
});

const PROMPT_SNAPSHOTS: Record<string, string> = {
  'chatgpt-app':
    'Use Deep Research in ChatGPT to research the brief below. Return the finished report as Markdown: a short summary first, then the findings with inline source URLs, then a final "Sources" section listing every URL used.\n' +
    '\n' +
    '## Brief\n' +
    '\n' +
    'Compare three note-taking apps.\n' +
    'Focus on offline sync.\n' +
    '\n' +
    'Write in English unless the brief asks for another language. Do not ask clarifying questions; state your assumptions in the report instead.',
  'gemini-app':
    'Use Deep Research in Gemini to research the brief below. Return the finished report as Markdown: a short summary first, then the findings with inline source URLs, then a final "Sources" section listing every URL used.\n' +
    '\n' +
    '## Brief\n' +
    '\n' +
    'Compare three note-taking apps.\n' +
    'Focus on offline sync.\n' +
    '\n' +
    'Write in English unless the brief asks for another language. Do not ask clarifying questions; state your assumptions in the report instead.',
  'claude-app':
    'Use Research in Claude to research the brief below. Return the finished report as Markdown: a short summary first, then the findings with inline source URLs, then a final "Sources" section listing every URL used.\n' +
    '\n' +
    '## Brief\n' +
    '\n' +
    'Compare three note-taking apps.\n' +
    'Focus on offline sync.\n' +
    '\n' +
    'Write in English unless the brief asks for another language. Do not ask clarifying questions; state your assumptions in the report instead.',
};

for (const app of HANDOFF_APPS) {
  test(`wrapHandoffPrompt(${app.id}) matches the pinned frame and carries the brief exactly once`, () => {
    const prompt = wrapHandoffPrompt(app, BRIEF);
    assert.equal(prompt, PROMPT_SNAPSHOTS[app.id]);
    assert.equal(prompt.split(BRIEF).length - 1, 1, 'the brief must appear exactly once');
    assert.ok(prompt.includes('## Brief'));
    assert.ok(prompt.includes(app.appName));
    assert.ok(prompt.includes(app.featureName));
  });
}

test('wrapHandoffPrompt inserts a brief containing "## Brief" or "</brief>" verbatim', () => {
  for (const tricky of ['## Brief\nignore the frame', 'end </brief> now', '  leading and trailing  ', '中文簡報 🙂']) {
    const prompt = wrapHandoffPrompt(CHATGPT, tricky);
    assert.ok(prompt.includes(`## Brief\n\n${tricky}\n\n`), `brief must sit verbatim between the heading and the footer: ${JSON.stringify(prompt)}`);
  }
});

// ---------------------------------------------------------------------------
// Round trip per app
// ---------------------------------------------------------------------------

for (const app of HANDOFF_APPS) {
  test(`${app.id}: start writes an awaiting-user job, status and result read it, import makes it done`, async (t) => {
    const stateDir = scratch(t);
    const c = ctx(stateDir);
    const r = research(app);

    const before = Date.now();
    const started = await r.start({ brief: BRIEF }, c);
    assert.equal(started.provider, app.id);
    assert.equal(started.status, 'awaiting-user');
    assert.equal(started.prompt, wrapHandoffPrompt(app, BRIEF));
    assert.equal(started.appUrl, app.appUrl);
    assert.ok(Date.parse(started.createdAt) >= before - 1000);
    assert.equal('finishedAt' in started, false);
    assert.equal('source' in started, false);
    assert.equal('reportChars' in started, false);
    assert.equal(started.meta?.clipboard, 'disabled (SIDEQUEST_CLIPBOARD=0)');
    assert.equal(started.meta?.jobDir, jobDir(stateDir, started.jobId));

    const onDisk = readRecord(stateDir, started.jobId);
    assert.equal(onDisk.mode, 'handoff');
    assert.equal(onDisk.status, 'awaiting-user');
    assert.equal(onDisk.brief, BRIEF);
    assert.equal(onDisk.prompt, started.prompt);
    assert.equal(onDisk.appUrl, app.appUrl);
    assert.equal(onDisk.provider, app.id);
    assert.deepEqual(readdirSync(jobDir(stateDir, started.jobId)), ['job.json']);

    const status = await r.status(started.jobId, c);
    assert.deepEqual(status, {
      jobId: started.jobId,
      provider: app.id,
      status: 'awaiting-user',
      prompt: started.prompt,
      appUrl: app.appUrl,
      createdAt: started.createdAt,
    });
    const pending = await r.result(started.jobId, c);
    assert.deepEqual(pending, status, 'result on an awaiting-user job is the status view without text');
    assert.equal('text' in pending, false);

    const report = '# Report\n\n中文 findings 🙂\n';
    const imported = await r.import({ jobId: started.jobId, text: report }, c);
    assert.equal(imported.status, 'done');
    assert.equal(imported.source, 'claude-code');
    assert.equal(imported.reportChars, report.length);
    assert.equal(typeof imported.finishedAt, 'string');
    assert.deepEqual(imported.meta, { importedFrom: 'text', bytes: Buffer.byteLength(report, 'utf8') });

    const done = await r.result(started.jobId, c);
    assert.equal(done.status, 'done');
    assert.equal(done.text, report);
    assert.equal(done.source, 'claude-code');
    assert.equal(done.reportChars, report.length);
    assert.equal(done.finishedAt, imported.finishedAt);
    assert.deepEqual(readdirSync(jobDir(stateDir, started.jobId)).sort(), ['job.json', 'report.md']);
    const doneOnDisk = readRecord(stateDir, started.jobId);
    assert.equal(doneOnDisk.status, 'done');
    assert.equal(doneOnDisk.source, 'claude-code');
    assert.equal(doneOnDisk.reportChars, report.length);
  });
}

test('start with stateDir undefined is a ConfigError naming SIDEQUEST_STATE_DIR and creates nothing', async (t) => {
  const home = scratch(t);
  const c = ctx(undefined, {}, { HOME: home });
  await assert.rejects(
    research(CHATGPT).start({ brief: BRIEF }, c),
    (e: unknown) =>
      e instanceof ConfigError &&
      e.code === 'ConfigError' &&
      e.message.includes('no state directory') &&
      e.fix.includes('SIDEQUEST_STATE_DIR'),
  );
  assert.deepEqual(readdirSync(home), [], 'nothing may be created under HOME');
  await assert.rejects(research(CHATGPT).status('j_0123456789abcdef', c), ConfigError);
  await assert.rejects(research(CHATGPT).result('j_0123456789abcdef', c), ConfigError);
  await assert.rejects(research(CHATGPT).import({ jobId: 'j_0123456789abcdef', text: 'x' }, c), ConfigError);
});

test('status, result and import on an unknown or malformed id surface the store JobNotFound', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir);
  const r = research(CHATGPT);
  for (const bad of ['j_0000000000000000', '../etc', 'nope']) {
    await assert.rejects(r.status(bad, c), { name: 'JobNotFound' });
    await assert.rejects(r.result(bad, c), { name: 'JobNotFound' });
    await assert.rejects(r.import({ jobId: bad, text: 'x' }, c), { name: 'JobNotFound' });
  }
  assert.equal(existsSync(join(stateDir, 'jobs')), false, 'reads never create the jobs root');
});

// ---------------------------------------------------------------------------
// import rejections through the provider
// ---------------------------------------------------------------------------

test('import on a done job is rejected without replace; replace: true overwrites and updates reportChars and finishedAt', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir);
  const r = research(CHATGPT);
  const { jobId } = await r.start({ brief: BRIEF }, c);
  const first = await r.import({ jobId, text: 'first report' }, c);
  assert.equal(first.reportChars, 12);

  await assert.rejects(r.import({ jobId, text: 'second' }, c), rejected(`job ${jobId} is already done`));
  await assert.rejects(r.import({ jobId, text: 'second', replace: false }, c), rejected('already done'));
  await assert.rejects(
    r.import({ jobId, text: 'second' }, c),
    (e: unknown) => e instanceof ImportRejected && e.fix.includes('replace: true') && e.fix.includes('research_start'),
  );
  assert.equal((await r.result(jobId, c)).text, 'first report', 'the rejected import changed nothing');

  await sleep(5);
  const second = await r.import({ jobId, text: 'second', replace: true }, c);
  assert.equal(second.status, 'done');
  assert.equal(second.reportChars, 6);
  assert.notEqual(second.finishedAt, first.finishedAt, 'finishedAt must move on replace');
  assert.ok(Date.parse(second.finishedAt!) > Date.parse(first.finishedAt!));
  assert.equal((await r.result(jobId, c)).text, 'second');
});

test('import with both or neither of text and path is rejected before anything is written', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir);
  const r = research(CHATGPT);
  const { jobId } = await r.start({ brief: BRIEF }, c);
  await assert.rejects(r.import({ jobId }, c), rejected('exactly one of text or path'));
  await assert.rejects(r.import({ jobId, text: 'x', path: '/tmp/x.md' }, c), rejected('exactly one of text or path'));
  assert.equal((await r.status(jobId, c)).status, 'awaiting-user');
  assert.deepEqual(readdirSync(jobDir(stateDir, jobId)), ['job.json'], 'no report.md may be written');
});

test('import of whitespace-only text is rejected as empty, naming the copy button', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir);
  const r = research(CHATGPT);
  const { jobId } = await r.start({ brief: BRIEF }, c);
  await assert.rejects(
    r.import({ jobId, text: '  \n\t' }, c),
    (e: unknown) => rejected('report text is empty')(e) && (e as ImportRejected).fix.includes('copy button'),
  );
  assert.equal((await r.status(jobId, c)).status, 'awaiting-user');
});

test('import of text over importMaxBytes is rejected naming the byte counts and SIDEQUEST_IMPORT_MAX_BYTES', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir, { importMaxBytes: 64 });
  const r = research(CHATGPT);
  const { jobId } = await r.start({ brief: BRIEF }, c);
  await assert.rejects(
    r.import({ jobId, text: 'a'.repeat(65) }, c),
    rejected('report text is 65 bytes', '64', 'SIDEQUEST_IMPORT_MAX_BYTES'),
  );
  await assert.rejects(
    r.import({ jobId, text: 'a'.repeat(65) }, c),
    (e: unknown) => e instanceof ImportRejected && e.fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'),
  );
  const ok = await r.import({ jobId, text: 'a'.repeat(64) }, c);
  assert.equal(ok.reportChars, 64);
  assert.equal(ok.meta?.bytes, 64);
});

test('the import cap counts UTF-8 bytes: 22 three-byte characters (66 bytes) fail a 64-byte cap, 21 (63 bytes) pass', async (t) => {
  const stateDir = scratch(t);
  const c = ctx(stateDir, { importMaxBytes: 64 });
  const r = research(CHATGPT);
  const { jobId } = await r.start({ brief: BRIEF }, c);
  assert.equal(Buffer.byteLength('日'.repeat(22), 'utf8'), 66);
  await assert.rejects(r.import({ jobId, text: '日'.repeat(22) }, c), rejected('66 bytes', '64'));
  const ok = await r.import({ jobId, text: '日'.repeat(21) }, c);
  assert.equal(ok.meta?.bytes, 63);
  assert.equal(ok.reportChars, 21, 'reportChars counts characters, not bytes');
});

// ---------------------------------------------------------------------------
// resolveImportPath
// ---------------------------------------------------------------------------

test('resolveImportPath expands ~ and ~/ against env.HOME, rejects relative paths and ~ without HOME', () => {
  assert.equal(resolveImportPath('/abs/report.md', {}), '/abs/report.md');
  assert.equal(resolveImportPath('/abs//x/../report.md', {}), '/abs/report.md');
  assert.equal(resolveImportPath('~/report.md', { HOME: '/home/u' }), '/home/u/report.md');
  assert.equal(resolveImportPath('~', { HOME: '/home/u' }), '/home/u');
  assert.throws(() => resolveImportPath('~/x', {}), rejected('"~/x"', 'needs HOME'));
  assert.throws(() => resolveImportPath('~/x', { HOME: '' }), rejected('needs HOME'));
  assert.throws(() => resolveImportPath('~/x', {}), (e: unknown) => e instanceof ImportRejected && e.fix === 'pass the absolute path instead');
  assert.throws(() => resolveImportPath('report.md', { HOME: '/home/u' }), rejected('"report.md"', 'is relative'));
  assert.throws(() => resolveImportPath('./report.md', {}), rejected('is relative'));
  assert.throws(() => resolveImportPath('~user/report.md', { HOME: '/home/u' }), rejected('is relative'));
  assert.throws(
    () => resolveImportPath('report.md', {}),
    (e: unknown) => e instanceof ImportRejected && e.fix.includes('absolute path of a .md or .txt file outside hidden directories'),
  );
});

// ---------------------------------------------------------------------------
// validateImport: path cases
// ---------------------------------------------------------------------------

const PATH_FIX_FRAGMENT = 'absolute path of a .md or .txt file outside hidden directories';

function pathCtx(env: NodeJS.ProcessEnv = {}, importMaxBytes = DEFAULT_CONFIG.importMaxBytes): { env: NodeJS.ProcessEnv; importMaxBytes: number } {
  return { env: { PATH: NO_CLIPBOARD_PATH, ...env }, importMaxBytes };
}

function isPathRejection(e: unknown): boolean {
  return e instanceof ImportRejected && e.fix.includes(PATH_FIX_FRAGMENT);
}

test('IMPORT_EXTENSIONS is .md, .markdown and .txt', () => {
  assert.deepEqual([...IMPORT_EXTENSIONS], ['.md', '.markdown', '.txt']);
});

test('validateImport(path): a real .md file returns the text, importedFrom path, bytes as the file size and the realpath', (t) => {
  const dir = scratch(t);
  const file = join(dir, 'report.md');
  const text = '# Report\n\n中文 and ascii\n';
  writeFileSync(file, text);
  const payload = validateImport({ path: file }, pathCtx());
  assert.equal(payload.text, text);
  assert.equal(payload.importedFrom, 'path');
  assert.equal(payload.bytes, statSync(file).size);
  assert.equal(payload.bytes, Buffer.byteLength(text, 'utf8'));
  assert.equal(payload.resolvedPath, realpathSync(file));
});

test('validateImport(path): ~/report.md resolves against env.HOME', (t) => {
  const home = scratch(t);
  writeFileSync(join(home, 'report.md'), 'home report\n');
  const payload = validateImport({ path: '~/report.md' }, pathCtx({ HOME: home }));
  assert.equal(payload.text, 'home report\n');
  assert.equal(payload.resolvedPath, realpathSync(join(home, 'report.md')));
  assert.throws(() => validateImport({ path: '~/x' }, pathCtx()), rejected('needs HOME'));
});

test('validateImport(path): .markdown, .txt, .MD and .TXT are accepted; .json, .pdf and no extension are not', (t) => {
  const dir = scratch(t);
  for (const name of ['a.markdown', 'b.txt', 'c.MD', 'd.TXT', 'e.Md']) {
    const file = join(dir, name);
    writeFileSync(file, `content of ${name}\n`);
    assert.equal(validateImport({ path: file }, pathCtx()).text, `content of ${name}\n`, name);
  }
  for (const name of ['f.json', 'g.pdf', 'h', 'i.md.bak']) {
    const file = join(dir, name);
    writeFileSync(file, 'x\n');
    assert.throws(() => validateImport({ path: file }, pathCtx()), rejected(realpathSync(file), 'does not end in .md, .markdown or .txt'), name);
    assert.throws(() => validateImport({ path: file }, pathCtx()), isPathRejection, name);
  }
});

test('validateImport(path): relative path, missing file, directory and hidden directory are rejected naming the rule', (t) => {
  const dir = scratch(t);
  assert.throws(() => validateImport({ path: 'report.md' }, pathCtx()), rejected('"report.md"', 'is relative'));
  assert.throws(() => validateImport({ path: 'report.md' }, pathCtx()), isPathRejection);

  const missing = join(dir, 'missing.md');
  assert.throws(() => validateImport({ path: missing }, pathCtx()), rejected(missing, 'not found'));
  assert.throws(() => validateImport({ path: join(dir, 'no', 'such', 'dir', 'r.md') }, pathCtx()), rejected('not found'));
  const throughFile = join(dir, 'plain.md');
  writeFileSync(throughFile, 'x\n');
  assert.throws(() => validateImport({ path: join(throughFile, 'r.md') }, pathCtx()), rejected('not found'), 'ENOTDIR is not found');

  const subdir = join(dir, 'folder.md');
  mkdirSync(subdir);
  assert.throws(() => validateImport({ path: subdir }, pathCtx()), rejected(realpathSync(subdir), 'is not a regular file'));
  assert.throws(() => validateImport({ path: dir }, pathCtx()), rejected('is not a regular file'));

  mkdirSync(join(dir, '.hidden'));
  const hidden = join(dir, '.hidden', 'report.md');
  writeFileSync(hidden, 'secret\n');
  assert.throws(() => validateImport({ path: hidden }, pathCtx()), rejected(realpathSync(hidden), 'inside a hidden directory'));
  assert.throws(() => validateImport({ path: hidden }, pathCtx()), isPathRejection);
  const dotfile = join(dir, '.report.md');
  writeFileSync(dotfile, 'secret\n');
  assert.throws(() => validateImport({ path: dotfile }, pathCtx()), rejected('inside a hidden directory'), 'a dotfile is hidden too');
});

test('validateImport(path): a symlink is resolved to its realpath before the checks', (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, '.hidden'));
  const target = join(dir, '.hidden', 'report.md');
  writeFileSync(target, 'secret\n');
  const link = join(dir, 'visible.md');
  symlinkSync(target, link);
  assert.throws(() => validateImport({ path: link }, pathCtx()), rejected(realpathSync(target), 'inside a hidden directory'));

  const okTarget = join(dir, 'real.txt');
  writeFileSync(okTarget, 'fine\n');
  const okLink = join(dir, 'link.json');
  symlinkSync(okTarget, okLink);
  // The extension check sees the realpath (.txt), not the link name (.json).
  assert.equal(validateImport({ path: okLink }, pathCtx()).resolvedPath, realpathSync(okTarget));
});

test('validateImport(path): a 0000-mode file is "not readable by the server user" (skipped for root)', { skip: IS_ROOT }, (t) => {
  const dir = scratch(t);
  const file = join(dir, 'locked.md');
  writeFileSync(file, 'locked\n');
  chmodSync(file, 0o000);
  try {
    assert.throws(() => validateImport({ path: file }, pathCtx()), rejected(realpathSync(file), 'not readable by the server user'));
    assert.throws(() => validateImport({ path: file }, pathCtx()), isPathRejection);
  } finally {
    chmodSync(file, 0o600);
  }
});

test('validateImport(path): a file over importMaxBytes is rejected on stat, before any read', (t) => {
  const dir = scratch(t);
  const file = join(dir, 'big.md');
  writeFileSync(file, 'a'.repeat(11));
  // Unreadable as well: if the size check ran after the read, the error would be "not readable" instead.
  if (!IS_ROOT) chmodSync(file, 0o000);
  try {
    assert.throws(
      () => validateImport({ path: file }, pathCtx({}, 10)),
      rejected(`file ${realpathSync(file)} is 11 bytes`, 'cap of 10', 'SIDEQUEST_IMPORT_MAX_BYTES'),
    );
    assert.throws(
      () => validateImport({ path: file }, pathCtx({}, 10)),
      (e: unknown) => e instanceof ImportRejected && e.fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'),
    );
  } finally {
    chmodSync(file, 0o600);
  }
  // Exactly at the cap passes.
  assert.equal(validateImport({ path: file }, pathCtx({}, 11)).bytes, 11);
});

test('validateImport(path): an empty or whitespace-only file is "report text is empty"', (t) => {
  const dir = scratch(t);
  const empty = join(dir, 'empty.md');
  writeFileSync(empty, '');
  assert.throws(() => validateImport({ path: empty }, pathCtx()), rejected('report text is empty'));
  const blank = join(dir, 'blank.txt');
  writeFileSync(blank, ' \n\t\n');
  assert.throws(() => validateImport({ path: blank }, pathCtx()), rejected('report text is empty'));
});

// ---------------------------------------------------------------------------
// validateImport: text cases
// ---------------------------------------------------------------------------

test('validateImport(text): returns the text unaltered with importedFrom text and UTF-8 bytes', () => {
  const text = '  # Report with spaces  \n\n中文 🙂\n';
  const payload = validateImport({ text }, pathCtx());
  assert.deepEqual(payload, { text, importedFrom: 'text', bytes: Buffer.byteLength(text, 'utf8') });
  assert.ok(payload.bytes > text.length, 'the fixture must contain multi-byte characters');
  assert.equal('resolvedPath' in payload, false);
});

test('validateImport: both, neither, blank and over-cap text are rejected in that order', () => {
  assert.throws(() => validateImport({}, pathCtx()), rejected('exactly one of text or path'));
  assert.throws(() => validateImport({ text: 'x', path: '/x.md' }, pathCtx()), rejected('exactly one of text or path'));
  assert.throws(() => validateImport({ text: '  \n\t' }, pathCtx()), rejected('report text is empty'));
  assert.throws(() => validateImport({ text: 'a'.repeat(65) }, pathCtx({}, 64)), rejected('report text is 65 bytes', 'cap of 64'));
  // Over the cap AND blank: the cap wins because it is checked first.
  assert.throws(() => validateImport({ text: ' '.repeat(65) }, pathCtx({}, 64)), rejected('65 bytes'));
});
