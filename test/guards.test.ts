import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_FLAGS } from './helpers/forbidden-flags.ts';

/**
 * Source guard (R010 and R011 support): the shipped server code must never
 * shell out, write to stdout (the MCP wire under stdio), mention the CLI
 * credential locations and API-key variables it is forbidden to touch (K002),
 * or name a CLI flag that widens the sandbox, auto-approves or changes how the
 * prompt is read. Every line is scanned, comments included. Only `src/` is
 * scanned: tests and shims may legitimately mention these words.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

/** Every `.ts` file under `src/`, recursively, as absolute paths. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => join(SRC, entry))
    .sort();
}

interface Forbidden {
  label: string;
  matches: (line: string) => boolean;
}

function literal(text: string): Forbidden {
  return { label: JSON.stringify(text), matches: (line) => line.includes(text) };
}

function pattern(re: RegExp): Forbidden {
  return { label: String(re), matches: (line) => re.test(line) };
}

const FORBIDDEN: readonly Forbidden[] = [
  // Shelling out or handing a command line to a shell.
  literal('shell: true'),
  literal('shell:true'),
  pattern(/\bexec\(/),
  pattern(/\bexecSync\(/),
  pattern(/\bexecFile\(/),
  pattern(/\bexecFileSync\(/),
  // stdout is the MCP wire; logs go to stderr.
  literal('console.log('),
  literal('process.stdout.write('),
  // Credential locations and API keys the server must never read (K002).
  literal('~/.codex'),
  literal('~/.gemini'),
  literal('.config/antigravity'),
  literal('auth.json'),
  literal('CODEX_HOME'),
  literal('OPENAI_API_KEY'),
  literal('GEMINI_API_KEY'),
  // CLI flags the argv modules must never emit (S02 research 4.1). Comments
  // count too, so the argv modules may not even name them.
  ...FORBIDDEN_FLAGS.map(literal),
];

/** `file:line: text` for every line of `files` that `forbidden` matches. */
function violations(files: readonly string[], forbidden: Forbidden): string[] {
  const hits: string[] = [];
  for (const file of files) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (forbidden.matches(line)) hits.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
      });
  }
  return hits;
}

test('the guard walks the real source tree (not vacuously empty)', () => {
  const files = sourceFiles().map((file) => relative(ROOT, file));
  for (const expected of [
    'src/index.ts',
    'src/server.ts',
    'src/subprocess.ts',
    'src/providers/cli-health.ts',
    'src/providers/codex-argv.ts',
    'src/providers/agy-argv.ts',
    'src/tools/list-providers.ts',
    'src/jobs/store.ts',
    'src/jobs/import.ts',
    'src/clipboard.ts',
    'src/providers/handoff.ts',
    'src/tools/research.ts',
    'src/host/index.ts',
    'src/host/framing.ts',
    'src/host/messages.ts',
    'src/install/chrome-host.ts',
    'src/install/extension-id.ts',
  ]) {
    assert.ok(files.includes(expected), `${expected} must be found by the walker; found: ${files.join(', ')}`);
  }
  assert.ok(files.length >= 10, `expected at least 10 source files, found ${files.length}`);
});

for (const forbidden of FORBIDDEN) {
  test(`src/ never contains ${forbidden.label}`, () => {
    const hits = violations(sourceFiles(), forbidden);
    assert.deepEqual(hits, [], `forbidden ${forbidden.label} in src/:\n${hits.join('\n')}`);
  });
}

test('src/index.ts imports nothing from fs', () => {
  const text = readFileSync(join(SRC, 'index.ts'), 'utf8');
  const fsImport = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/;
  assert.doesNotMatch(text, fsImport, 'the entry point must not touch the filesystem');
});

test('src/ files that spawn a process pass an argument array with shell: false', () => {
  // Every spawn( site must sit in a file that also states `shell: false`
  // explicitly, so the intent is visible where the process starts.
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8');
    if (/\bspawn\(/.test(text)) {
      assert.ok(text.includes('shell: false'), `${relative(ROOT, file)} spawns without an explicit shell: false`);
    }
  }
});

test('the forbidden-flag list is the full S02 list and every entry is a guard', () => {
  assert.deepEqual(
    [...FORBIDDEN_FLAGS],
    [
      '--dangerously-bypass-approvals-and-sandbox',
      '--dangerously-bypass-hook-trust',
      '--approve-for-me',
      '--dangerously-skip-permissions',
      'danger-full-access',
      'workspace-write',
      '--full-auto',
      '--yolo',
      '--trust',
      '--add-dir',
      '--cloud',
      '--remote',
      '--oss',
      'accept-edits',
      '--input-format',
      '--prompt-interactive',
    ],
  );
  const labels = FORBIDDEN.map((entry) => entry.label);
  for (const flag of FORBIDDEN_FLAGS) {
    assert.ok(labels.includes(JSON.stringify(flag)), `${flag} must be a FORBIDDEN entry`);
  }
});

test('the forbidden-flag guard matches a flag planted in a comment (not vacuous)', () => {
  for (const flag of FORBIDDEN_FLAGS) {
    const entry = FORBIDDEN.find((candidate) => candidate.label === JSON.stringify(flag));
    assert.ok(entry, `${flag} must be a FORBIDDEN entry`);
    assert.equal(entry.matches(`  // never pass ${flag} to the CLI`), true, flag);
    assert.equal(entry.matches(`  '--disable', 'shell_tool',`), false, flag);
  }
});

test('approval_policy appears under src/ only in codex-argv.ts and only with the value never (D047)', () => {
  const mentioning = sourceFiles()
    .filter((file) => readFileSync(file, 'utf8').includes('approval_policy'))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(mentioning, ['src/providers/codex-argv.ts']);
  const lines = readFileSync(join(SRC, 'providers', 'codex-argv.ts'), 'utf8').split('\n');
  const assignments = lines.filter((line) => line.includes('approval_policy') && line.includes('='));
  assert.ok(assignments.length >= 1, 'the argv element must be present');
  for (const line of assignments) {
    assert.ok(line.includes('approval_policy="never"'), `the only approval policy is never: ${line.trim()}`);
  }
});

test('no src/ file passes a --mode flag to agy (D047: plan mode was inert with --disable-slash-commands)', () => {
  assert.deepEqual(violations(sourceFiles(), literal("'--mode'")), []);
  assert.deepEqual(violations(sourceFiles(), literal('--mode plan')), []);
});

test('src/subprocess.ts starts the child detached (process-group kill) with shell: false', () => {
  const text = readFileSync(join(SRC, 'subprocess.ts'), 'utf8');
  for (const needle of ['detached: true', 'shell: false']) {
    assert.ok(text.includes(needle), `src/subprocess.ts must contain ${JSON.stringify(needle)}`);
  }
});

test('the only src/ files that spawn a process are cli-health.ts and subprocess.ts', () => {
  const spawning = sourceFiles()
    .filter((file) => /\bspawn\(/.test(readFileSync(file, 'utf8')))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(spawning, ['src/providers/cli-health.ts', 'src/subprocess.ts']);
});

test('`pbcopy` appears under src/ only in src/clipboard.ts', () => {
  // The clipboard module is the one place that knows the tool's name; the
  // handoff provider and the research handlers only see a ClipboardOutcome.
  const mentioning = sourceFiles()
    .filter((file) => readFileSync(file, 'utf8').includes('pbcopy'))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(mentioning, ['src/clipboard.ts']);
});

/** Every `.ts` under `src/<dir>`, recursively; an absent directory is an empty list (src/install/ arrives with T03). */
function sourceFilesUnder(dir: string): string[] {
  const root = join(SRC, dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => join(root, entry))
    .sort();
}

test('src/jobs/*.ts, src/providers/handoff.ts, src/host/**/*.ts and src/install/**/*.ts import no node:child_process and contain no spawn(', () => {
  // The store, the handoff provider, the native messaging host (D031: spawns
  // nothing) and the install command (T03) share one pin, so a file added
  // under src/host/ or src/install/ is covered without touching this test.
  const files = [
    ...sourceFilesUnder('jobs'),
    join(SRC, 'providers', 'handoff.ts'),
    ...sourceFilesUnder('host'),
    ...sourceFilesUnder('install'),
  ];
  const names = files.map((file) => relative(ROOT, file));
  assert.ok(files.length >= 8, `expected the two store modules, handoff.ts, the three host modules and the two install modules, found ${files.length}`);
  for (const expected of [
    'src/jobs/store.ts',
    'src/jobs/import.ts',
    'src/host/index.ts',
    'src/host/framing.ts',
    'src/host/messages.ts',
    'src/install/chrome-host.ts',
    'src/install/extension-id.ts',
  ]) {
    assert.ok(names.includes(expected), `${expected} must be covered by this pin; found: ${names.join(', ')}`);
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /child_process/, `${relative(ROOT, file)} must not import child_process`);
    assert.doesNotMatch(text, /\bspawn\(/, `${relative(ROOT, file)} must not spawn`);
  }
});

/**
 * A synchronous write aimed at fd 1 by literal: `writeSync(1, ...)`,
 * `writeFileSync(1, ...)`, a wrapper such as the host's `writeAllSync(1, ...)`,
 * or the `process.stdout.fd` spelling. Under stdio fd 1 is the MCP wire for
 * the server and the native messaging reply for the host, so only the two
 * binaries that own their stdout may write to it.
 */
const FD1_WRITE = /\bwrite\w*Sync\(\s*(1|process\.stdout\.fd)\b/;
/** The host entry point (T01) and the install command's stdout report (T03). */
const FD1_WRITERS = ['src/host/index.ts', 'src/install/chrome-host.ts'] as const;

test('the fd-1 write pattern matches a literal fd 1 and process.stdout.fd, not a variable fd or a path (not vacuous)', () => {
  for (const hit of ['writeSync(1, data)', 'writeSync( 1, data, 0, 4)', 'writeFileSync(1, text)', 'writeAllSync(1, encodeFrame(reply))', 'writeSync(process.stdout.fd, text)']) {
    assert.equal(FD1_WRITE.test(hit), true, hit);
  }
  for (const miss of ['writeSync(fd, data)', 'writeSync(10, data)', 'writeFileSync(path, text)', 'writeSync(2, data)', 'writeAtomic(finalPath, data)']) {
    assert.equal(FD1_WRITE.test(miss), false, miss);
  }
});

test('the only src/ files that write to fd 1 are src/host/index.ts and src/install/chrome-host.ts', () => {
  const writers = sourceFiles()
    .filter((file) => FD1_WRITE.test(readFileSync(file, 'utf8')))
    .map((file) => relative(ROOT, file));
  for (const writer of writers) {
    assert.ok(
      (FD1_WRITERS as readonly string[]).includes(writer),
      `${writer} writes to fd 1 but is not one of the allowed writers (${FD1_WRITERS.join(', ')})`,
    );
  }
  // Both allowed writers exist now (T01 host, T03 install command), so the
  // pin is exact in both directions: no stranger writes to fd 1, and neither
  // owner has silently stopped (which would make the pin vacuous).
  assert.deepEqual(
    [...writers].sort(),
    [...FD1_WRITERS].sort(),
    `the fd-1 writers must be exactly ${FD1_WRITERS.join(', ')}; found: ${writers.join(', ')}`,
  );
});

test('the argv modules are pure: no child_process, fs, net or process access', () => {
  for (const name of ['codex-argv.ts', 'agy-argv.ts']) {
    const text = readFileSync(join(SRC, 'providers', name), 'utf8');
    assert.doesNotMatch(text, /node:(child_process|fs|net|http|https|os)/, `${name} must not import an I/O module`);
    assert.doesNotMatch(text, /\bprocess\.(env|argv|cwd)/, `${name} must not read the process state`);
    assert.doesNotMatch(text, /\bspawn\(/, `${name} must not spawn`);
  }
});
