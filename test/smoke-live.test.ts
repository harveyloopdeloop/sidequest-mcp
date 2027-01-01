import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withPreamble } from '../src/providers/ask-preamble.ts';
import { handoffApp, wrapHandoffPrompt } from '../src/providers/handoff.ts';
import { CLEAN_PATH, NO_CLIPBOARD_PATH, clipboardShimPath, shimPath } from './helpers/client.ts';

/**
 * The manual live smoke script (scripts/smoke-live.ts, R016) is never part of
 * `npm test` as a test file; these cases spawn it the way `npm run smoke:live`
 * does and exercise only its offline paths: usage errors, `preflight` against
 * no CLIs, the shims in every status mode, a planted `sidequest-ask-*`
 * leftover, and the `research` subcommands against the built server with the
 * job store under a scratch dir. HOME and TMPDIR point at a scratch directory
 * so the script's temp dir scan and home redaction are under the test's
 * control; PATH is either the clean PATH (no CLIs) or the shims first. Every
 * case asserts that no `@` token reached stdout or stderr: the agy shim prints
 * an account email on `login --status`, and the script must never echo it.
 *
 * CLIPBOARD HAZARD for the research cases: the script passes its environment
 * to the server unchanged, and `research_start` copies the prompt through
 * `pbcopy` on that PATH; `/usr/bin/pbcopy` is the developer's real clipboard.
 * Every research case therefore builds its environment with `researchEnv`,
 * whose PATH is `NO_CLIPBOARD_PATH` (`/bin`) or the clipboard shim's PATH and
 * never `CLEAN_PATH`; the module-level assertions below pin that.
 */

const SCRIPT = fileURLToPath(new URL('../scripts/smoke-live.ts', import.meta.url));

interface ScriptRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout followed by stderr, for assertions that do not care which stream. */
  all: string;
}

/** Spawn the script; `stdin`, when given, is piped in and closed (for `--text-from-stdin`), otherwise stdin is ignored. */
function runScript(args: readonly string[], env: Record<string, string>, stdin?: string): Promise<ScriptRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], {
      env,
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, all: `${stdout}${stderr}` }));
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

/** A scratch directory used as HOME and TMPDIR for one spawned script, removed with the test. */
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scriptEnv(dir: string, overrides: Record<string, string> = {}): Record<string, string> {
  return { HOME: dir, TMPDIR: dir, PATH: CLEAN_PATH, ...overrides };
}

function assertNoAtToken(run: ScriptRun): void {
  assert.ok(!run.all.includes('@'), `the smoke script printed an @ token:\n${run.all}`);
}

test('smoke-live: no arguments prints the usage and exits 2', async (t) => {
  const run = await runScript([], scriptEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /usage: npm run smoke:live -- preflight/);
  assert.match(run.stderr, /smoke:live -- ask \[codex-cli\|gemini-cli\|all\] \[prompt\.\.\.\]/);
  assert.match(run.stderr, /^ {7}npm run smoke:live -- e2e$/m);
  assert.equal(run.stdout, '');
  assertNoAtToken(run);
});

test('smoke-live: an unknown subcommand prints the usage and exits 2', async (t) => {
  const run = await runScript(['frobnicate'], scriptEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /usage: npm run smoke:live -- preflight/);
  assertNoAtToken(run);
});

test('smoke-live: preflight with extra arguments is a usage error (exit 2)', async (t) => {
  const run = await runScript(['preflight', 'now'], scriptEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /usage:/);
  assertNoAtToken(run);
});

test('smoke-live: ask with an unknown provider selection exits 2 before anything is spawned', async (t) => {
  const run = await runScript(['ask', 'nope', 'What is new?'], scriptEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /unknown provider selection "nope"/);
  assert.match(run.stderr, /usage:/);
  assert.ok(!run.all.includes('list_providers'), 'no server call may happen on a usage error');
  assertNoAtToken(run);
});

test('smoke-live: preflight with no CLIs on PATH reports both as missing and exits 1', async (t) => {
  const run = await runScript(['preflight'], scriptEnv(scratch(t)));
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^codex: missing \(not on PATH\)$/m);
  assert.match(run.stdout, /^agy: missing \(not on PATH\)$/m);
  assert.match(run.stdout, /^agy server status \(preflight\): skipped \(agy missing\)$/m);
  assert.match(run.stdout, /^leftovers: none/m);
  assert.match(run.stdout, /^preflight: FAIL codex: missing/m);
  assert.match(run.stdout, /^preflight: FAIL agy: missing/m);
  assert.doesNotMatch(run.stdout, /preflight: PASS/);
  assertNoAtToken(run);
});

test('smoke-live: preflight with healthy shims passes (exit 0) and never prints the account email', async (t) => {
  const dir = scratch(t);
  const run = await runScript(['preflight'], scriptEnv(dir, { PATH: shimPath(), SHIM_MODE: 'ok' }));
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^codex: logged in \(.*\/test\/shims\/codex\)$/m);
  assert.match(run.stdout, /^agy: logged in \(.*\/test\/shims\/agy\)$/m);
  // The shim has no `server status` branch: the script reports how it ended and echoes its (redacted) output.
  assert.match(run.stdout, /^agy server status \(preflight\): exit 2$/m);
  assert.match(run.stdout, /^  ! shim: unsupported argv: server status$/m);
  // HOME is the scratch dir, which is also TMPDIR, so the temp path is printed as `~`.
  assert.match(run.stdout, /^leftovers: none \(sidequest-ask-\* in ~\)$/m);
  assert.match(run.stdout, /^preflight: PASS$/m);
  assert.ok(!run.all.includes('example.com'), 'the shim account line must not be echoed');
  assertNoAtToken(run);
});

test('smoke-live: preflight with logged-out shims names both CLIs and exits 1', async (t) => {
  const run = await runScript(['preflight'], scriptEnv(scratch(t), { PATH: shimPath(), SHIM_MODE: 'not-logged-in' }));
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^codex: not logged in \(.*codex login status exited 1\)$/m);
  assert.match(run.stdout, /^agy: not logged in \(.*agy login --status exited 1\)$/m);
  assert.match(run.stdout, /^preflight: FAIL codex: not logged in/m);
  assert.match(run.stdout, /^preflight: FAIL agy: not logged in/m);
  assertNoAtToken(run);
});

test('smoke-live: preflight with a shim whose status check fails oddly reports installed, not logged in', async (t) => {
  const run = await runScript(['preflight'], scriptEnv(scratch(t), { PATH: shimPath(), SHIM_MODE: 'weird' }));
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^codex: installed at .* but codex login status exit 3$/m);
  assert.match(run.stdout, /^agy: installed at .* but agy login --status exit 3$/m);
  assert.doesNotMatch(run.stdout, /logged in \(/);
  assertNoAtToken(run);
});

test('smoke-live: preflight reports a sidequest-ask-* leftover in the temp dir and exits 1', async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'sidequest-ask-leftover1'));
  mkdirSync(join(dir, 'sidequest-ask-leftover2'));
  mkdirSync(join(dir, 'unrelated-dir'));
  const run = await runScript(['preflight'], scriptEnv(dir, { PATH: shimPath(), SHIM_MODE: 'ok' }));
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^codex: logged in/m);
  assert.match(run.stdout, /^leftovers: 2 sidequest-ask-\* in .*: sidequest-ask-leftover1, sidequest-ask-leftover2$/m);
  assert.doesNotMatch(run.stdout, /unrelated-dir/);
  assert.match(run.stdout, /^preflight: FAIL leftovers: 2 /m);
  assertNoAtToken(run);
});

test('smoke-live: the home directory prefix is redacted to ~ in every printed path', async (t) => {
  // TMPDIR is a directory below HOME: the leftovers line must show `~/tmp`, never the HOME path itself.
  const home = scratch(t);
  const tmp = join(home, 'tmp');
  mkdirSync(tmp);
  const run = await runScript(['preflight'], scriptEnv(home, { PATH: shimPath(), SHIM_MODE: 'ok', TMPDIR: tmp }));
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^leftovers: none \(sidequest-ask-\* in ~\/tmp\)$/m);
  assert.ok(!run.all.includes(home), `the HOME path must be redacted:\n${run.all}`);
});

test('smoke-live: source posture (argv arrays, shell: false, no exec, no credential paths)', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.ok(text.includes('shell: false'), 'every spawn must state shell: false');
  assert.ok(!text.includes('shell: true') && !text.includes('shell:true'));
  assert.doesNotMatch(text, /\bexec(?:Sync|File|FileSync)?\(/, 'no exec family call');
  for (const needle of ['~/.codex', '~/.gemini', '.config/antigravity', 'auth.json', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) {
    assert.ok(!text.includes(needle), `scripts/smoke-live.ts must not mention ${needle}`);
  }
  assert.ok(text.includes("timeout: ASK_TIMEOUT_MS"), 'ask must pass the long client timeout (the SDK default is 60 s)');
  assert.ok(text.includes('25 * 60_000'), 'the client timeout is 25 minutes');
  assert.ok(text.includes('timeout: RESEARCH_TIMEOUT_MS'), 'research calls pass their own client timeout');
  assert.ok(text.includes('JOB_ID_PATTERN.test('), 'the jobId is validated against the pattern before use');
  assert.ok(!text.includes('pbpaste'), 'the script never reads the clipboard');
  // e2e (D029, D047): no script-side guidance sentence any more (the server prepends its own preamble), the gemini
  // leg asks DEFAULT_PROMPT as is, the 60 000-char stand-in and the work dir removed in a finally.
  assert.ok(!text.includes('AGY_GUIDANCE'), 'the script-side agy guidance sentence is gone (D047: the server preamble replaces it)');
  assert.ok(text.includes("askLeg(client, 'gemini-cli', DEFAULT_PROMPT, agyPath)"), 'the gemini leg asks DEFAULT_PROMPT unchanged');
  assert.ok(text.includes('const E2E_REPORT_CHARS = 60000;'), 'the stand-in report is 60 000 characters');
  assert.ok(text.includes('rmSync(work, { recursive: true, force: true })'), 'the e2e work dir is removed');
});

// ---------------------------------------------------------------------------
// research subcommands (S03): each is one research_* call against the built
// server in a fresh process, so `import` and `result` read a job that an
// earlier process wrote (R004).
// ---------------------------------------------------------------------------

const UNKNOWN_JOB = 'j_0000000000000000';
const BRIEF = 'Compare two static site generators for a docs site. Focus on search and versioning.';
const DEFAULT_BRIEF = 'What changed in the Node.js release schedule in 2026? Cite sources.';
const REPORT_CHARS = 60000;
const STDIN_REPORT = '0123456789';

/**
 * Environment for a research case: HOME and XDG_STATE_HOME are the scratch
 * dir, so the job store lands under `<scratch>/sidequest-mcp` and the script
 * prints the jobDir as `~/sidequest-mcp/...`; TMPDIR too; PATH is
 * `NO_CLIPBOARD_PATH` unless the case gives the clipboard shim's PATH, and
 * may never contain `/usr/bin`, where the real pbcopy lives.
 */
function researchEnv(dir: string, overrides: Record<string, string> = {}): Record<string, string> {
  const env = { HOME: dir, XDG_STATE_HOME: dir, TMPDIR: dir, PATH: NO_CLIPBOARD_PATH, ...overrides };
  assert.ok(!env.PATH.includes('/usr/bin'), `a research case PATH must never contain /usr/bin: ${env.PATH}`);
  return env;
}

// Module-level: the env builder can never hand the spawned server a PATH with the real pbcopy on it.
assert.ok(!researchEnv('/nonexistent').PATH.includes('/usr/bin'), 'the default research PATH must never contain /usr/bin');
assert.ok(
  !researchEnv('/nonexistent', { PATH: clipboardShimPath() }).PATH.includes('/usr/bin'),
  'the clipboard shim research PATH must never contain /usr/bin',
);
assert.throws(() => researchEnv('/nonexistent', { PATH: CLEAN_PATH }), /never contain \/usr\/bin/);

/** The `  jobId: j_...` line of a `research start` stdout. */
function jobIdOf(run: ScriptRun): string {
  const match = /^ {2}jobId: (j_[0-9a-f]{16})$/m.exec(run.stdout);
  assert.ok(match, `no jobId line in:\n${run.stdout}`);
  return match[1];
}

/** The server's stderr is echoed as `[server] ...` lines; none may carry an `@` token. */
function assertServerEchoClean(run: ScriptRun): void {
  for (const line of run.stderr.split('\n')) {
    if (line.startsWith('[server] ')) assert.ok(!line.includes('@'), `server stderr echo carries an @ token: ${line}`);
  }
}

/** A 60 000-character report: a heading, then lines of text, so it has newlines in it. */
function buildReport(): string {
  let report = '# Smoke report\n';
  while (report.length < REPORT_CHARS) report += 'a line of report text for the smoke-live test\n';
  return report.slice(0, REPORT_CHARS);
}

test('smoke-live: research without a subcommand prints the usage (with the research lines) and exits 2', async (t) => {
  const run = await runScript(['research'], researchEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /^research needs a subcommand: start, status, import or result$/m);
  assert.match(run.stderr, /usage: npm run smoke:live -- preflight/);
  assert.match(run.stderr, /smoke:live -- research start <chatgpt-app\|gemini-app\|claude-app> \[brief\.\.\.\]/);
  assert.match(run.stderr, /smoke:live -- research status <jobId>/);
  assert.match(run.stderr, /smoke:live -- research import <jobId> --path <file> \| --text-from-stdin \[--replace\]/);
  assert.match(run.stderr, /smoke:live -- research result <jobId> \[--offset N\]/);
  // npm 11 parses --path, --text-from-stdin, --replace and --offset as its own options unless the command carries --,
  // so every printed command must (the live run of S03 T05 hit this).
  assert.doesNotMatch(run.stderr, /npm run smoke:live (?!-- )/, 'every usage line must put -- after smoke:live');
  assert.equal(run.stdout, '');
  assertNoAtToken(run);
});

test('smoke-live: an unknown research subcommand exits 2', async (t) => {
  const run = await runScript(['research', 'frobnicate', UNKNOWN_JOB], researchEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /^unknown research subcommand "frobnicate"$/m);
  assert.match(run.stderr, /usage:/);
  assert.equal(run.stdout, '');
  assertNoAtToken(run);
});

test('smoke-live: research start with an unknown provider (a CLI provider included) exits 2 before any server starts', async (t) => {
  const dir = scratch(t);
  for (const provider of ['nope', 'codex-cli']) {
    const run = await runScript(['research', 'start', provider, 'a brief'], researchEnv(dir));
    assert.equal(run.code, 2, run.all);
    assert.match(run.stderr, new RegExp(`^unknown research provider "${provider}"$`, 'm'));
    assert.match(run.stderr, /usage:/);
    assert.equal(run.stdout, '', 'nothing may reach stdout (no server call) on a usage error');
    assertNoAtToken(run);
  }
  const missing = await runScript(['research', 'start'], researchEnv(dir));
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /^unknown research provider ""$/m);
  assert.equal(missing.stdout, '');
});

test('smoke-live: research status/import/result with a malformed jobId exit 2 before any server starts', async (t) => {
  const dir = scratch(t);
  const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['status', 'nope', []],
    ['status', 'j_', []],
    ['status', 'J_0000000000000000', []],
    ['status', 'j_0000000000000000/..', []],
    ['status', 'j_00000000000000000', []],
    ['result', '../etc', []],
    ['import', 'j_000000000000000g', ['--text-from-stdin']],
  ];
  for (const [action, id, flags] of cases) {
    const run = await runScript(['research', action, id, ...flags], researchEnv(dir));
    assert.equal(run.code, 2, `${action} ${id}:\n${run.all}`);
    assert.match(run.stderr, new RegExp(`^research ${action} needs a jobId of the form j_<16 hex chars>, got `, 'm'));
    assert.match(run.stderr, /usage:/);
    assert.equal(run.stdout, '', 'nothing may reach stdout (no server call) on a usage error');
    assertNoAtToken(run);
  }
  const none = await runScript(['research', 'status'], researchEnv(dir));
  assert.equal(none.code, 2);
  assert.match(none.stderr, /needs a jobId of the form j_<16 hex chars>, got ""$/m);
  const extra = await runScript(['research', 'status', UNKNOWN_JOB, 'more'], researchEnv(dir));
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /^research status takes only the jobId, got \["more"\]$/m);
  assert.equal(extra.stdout, '');
});

test('smoke-live: research import without --path/--text-from-stdin, with both, or with a bad flag exits 2', async (t) => {
  const dir = scratch(t);
  const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
    [[], /^research import needs exactly one of --path <file> or --text-from-stdin$/m],
    [['--replace'], /^research import needs exactly one of --path <file> or --text-from-stdin$/m],
    [['--path', join(dir, 'report.md'), '--text-from-stdin'], /^research import needs exactly one of/m],
    [['--path'], /^--path needs a file argument$/m],
    [['--path', '--replace'], /^--path needs a file argument$/m],
    [['--path', join(dir, 'a.md'), '--path', join(dir, 'b.md')], /^--path given twice$/m],
    [['--text-from-stdin', '--bogus'], /^unknown research import flag "--bogus"$/m],
  ];
  for (const [flags, expected] of cases) {
    const run = await runScript(['research', 'import', UNKNOWN_JOB, ...flags], researchEnv(dir));
    assert.equal(run.code, 2, `${flags.join(' ')}:\n${run.all}`);
    assert.match(run.stderr, expected);
    assert.match(run.stderr, /usage:/);
    assert.equal(run.stdout, '', 'nothing may reach stdout (no server call) on a usage error');
    assertNoAtToken(run);
  }
});

test('smoke-live: research result with a bad --offset or extra arguments exits 2', async (t) => {
  const dir = scratch(t);
  const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
    [['--offset', 'abc'], /^--offset needs a non-negative integer, got "abc"$/m],
    [['--offset', '-1'], /^--offset needs a non-negative integer, got "-1"$/m],
    [['--offset', '1.5'], /^--offset needs a non-negative integer, got "1.5"$/m],
    [['--offset'], /^research result takes only \[--offset N\], got \["--offset"\]$/m],
    [['extra'], /^research result takes only \[--offset N\], got \["extra"\]$/m],
    [['--offset', '10', 'more'], /^research result takes only \[--offset N\], got /m],
  ];
  for (const [flags, expected] of cases) {
    const run = await runScript(['research', 'result', UNKNOWN_JOB, ...flags], researchEnv(dir));
    assert.equal(run.code, 2, `${flags.join(' ')}:\n${run.all}`);
    assert.match(run.stderr, expected);
    assert.match(run.stderr, /usage:/);
    assert.equal(run.stdout, '');
    assertNoAtToken(run);
  }
});

test('smoke-live: research start chatgpt-app with no clipboard tool on PATH prints the awaiting-user job with its jobDir under ~ and exits 0', async (t) => {
  const dir = scratch(t);
  const run = await runScript(['research', 'start', 'chatgpt-app', BRIEF], researchEnv(dir));
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^smoke:live research start chatgpt-app \(brief \d+ chars, client timeout 60000 ms\)$/m);
  assert.match(run.stdout, /^server: .*dist\/index\.js$/m);
  assert.match(run.stdout, /^research_start chatgpt-app: ok in \d+ ms$/m);
  assert.match(run.stdout, /^ {2}jobId: j_[0-9a-f]{16}$/m);
  assert.match(run.stdout, /^ {2}status: awaiting-user$/m);
  assert.match(run.stdout, /^ {2}appUrl: https:\/\/chatgpt\.com\/$/m);
  const meta = /^ {2}meta: (.*)$/m.exec(run.stdout);
  assert.ok(meta, `no meta line in:\n${run.stdout}`);
  assert.match(meta[1], /"clipboard":"skipped \(no pbcopy on PATH\)"/);
  assert.match(meta[1], /"jobDir":"~\/sidequest-mcp\/jobs\/j_[0-9a-f]{16}"/);
  assert.ok(!run.all.includes(dir), `the scratch HOME must be printed as ~:\n${run.all}`);
  assert.match(run.stdout, /^ {2}prompt \(first 400 of \d+ chars\):$/m);
  assert.match(run.stdout, /^ {2}\| ## Brief$/m);
  assert.ok(run.stdout.includes(`  | ${BRIEF}`), `the brief must be in the prompt preview:\n${run.stdout}`);
  assert.match(run.stdout, /^smoke:live research start: PASS$/m);
  // No CLI is involved: none of the ask-side checks run.
  assert.doesNotMatch(run.stdout, /leftovers:|survivors:|agy server status|list_providers/);
  assertNoAtToken(run);
  assertServerEchoClean(run);
  // The job landed in the scratch state dir (XDG_STATE_HOME) and the jobId printed is the one on disk.
  assert.deepEqual(readdirSync(join(dir, 'sidequest-mcp', 'jobs')), [jobIdOf(run)]);
});

test('smoke-live: research start with the clipboard shim on PATH reports copied and the shim received exactly the wrapped prompt', async (t) => {
  const dir = scratch(t);
  const shimLog = join(dir, 'shim.log');
  const run = await runScript(
    ['research', 'start', 'gemini-app', BRIEF],
    researchEnv(dir, { PATH: clipboardShimPath(), SHIM_LOG: shimLog }),
  );
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^ {2}appUrl: https:\/\/gemini\.google\.com\/app$/m);
  assert.match(run.stdout, /^ {2}meta: \{"clipboard":"copied","jobDir":"~\/sidequest-mcp\/jobs\/j_[0-9a-f]{16}"\}$/m);
  assert.equal(readFileSync(`${shimLog}.clip`, 'utf8'), wrapHandoffPrompt(handoffApp('gemini-app'), BRIEF));
  assert.match(readFileSync(shimLog, 'utf8'), /^pbcopy $/m);
  // The server's one clipboard log line is echoed (redacted) as a [server] line.
  assert.match(run.stderr, /^\[server\] \[sidequest-mcp\] clipboard pbcopy: exit in \d+ ms$/m);
  assert.match(run.stdout, /^smoke:live research start: PASS$/m);
  assertNoAtToken(run);
  assertServerEchoClean(run);
});

test('smoke-live: research status, import by path and by stdin, result paging and replace on one job across fresh server processes', async (t) => {
  const dir = scratch(t);
  const env = researchEnv(dir);
  const runs: ScriptRun[] = [];
  const run = async (args: readonly string[], stdin?: string): Promise<ScriptRun> => {
    const result = await runScript(args, env, stdin);
    runs.push(result);
    return result;
  };

  const start = await run(['research', 'start', 'claude-app']);
  assert.equal(start.code, 0, start.all);
  assert.match(start.stdout, /^ {2}appUrl: https:\/\/claude\.ai\/new$/m);
  assert.ok(start.stdout.includes(`  | ${DEFAULT_BRIEF}`), `the default brief must be used:\n${start.stdout}`);
  const jobId = jobIdOf(start);

  const status = await run(['research', 'status', jobId]);
  assert.equal(status.code, 0, status.all);
  assert.match(status.stdout, new RegExp(`^research_status ${jobId}: ok in \\d+ ms$`, 'm'));
  assert.match(status.stdout, new RegExp(`^ {2}jobId: ${jobId}$`, 'm'));
  assert.match(status.stdout, /^ {2}status: awaiting-user$/m);
  assert.match(status.stdout, /^ {2}createdAt: \d{4}-\d{2}-\d{2}T[\d:.]+Z$/m);
  assert.match(status.stdout, /^ {2}appUrl: https:\/\/claude\.ai\/new$/m);
  assert.match(status.stdout, /^ {2}prompt \(first 200 of \d+ chars\):$/m);
  assert.doesNotMatch(status.stdout, /^ {2}(finishedAt|source|reportChars):/m);
  assert.match(status.stdout, /^smoke:live research status: PASS$/m);

  // result before the import answers like status: no text, no paging fields, no error.
  const pending = await run(['research', 'result', jobId]);
  assert.equal(pending.code, 0, pending.all);
  assert.match(pending.stdout, new RegExp(`^research_result ${jobId}: ok in \\d+ ms$`, 'm'));
  assert.match(pending.stdout, /^ {2}status: awaiting-user$/m);
  assert.match(pending.stdout, /^ {2}prompt \(first 200 of \d+ chars\):$/m);
  assert.doesNotMatch(pending.stdout, /truncated:|^next:|text \(first/m);
  assert.match(pending.stdout, /^smoke:live research result: PASS$/m);

  const reportPath = join(dir, 'report.md');
  writeFileSync(reportPath, buildReport());
  const imported = await run(['research', 'import', jobId, '--path', reportPath]);
  assert.equal(imported.code, 0, imported.all);
  assert.match(imported.stdout, new RegExp(`^smoke:live research import ${jobId} \\(path ~/report\\.md\\)$`, 'm'));
  assert.match(imported.stdout, new RegExp(`^research_import ${jobId}: ok in \\d+ ms$`, 'm'));
  assert.match(imported.stdout, /^ {2}status: done$/m);
  assert.match(imported.stdout, /^ {2}source: claude-code$/m);
  assert.match(imported.stdout, /^ {2}reportChars: 60000$/m);
  assert.match(imported.stdout, /^ {2}meta: \{"importedFrom":"path","bytes":60000\}$/m);
  assert.match(imported.stdout, /^smoke:live research import: PASS$/m);

  const page1 = await run(['research', 'result', jobId]);
  assert.equal(page1.code, 0, page1.all);
  assert.match(page1.stdout, /^ {2}truncated: true {2}totalChars: 60000 {2}offset: 0 {2}nextOffset: 20000$/m);
  assert.match(page1.stdout, /^ {2}status: done$/m);
  assert.match(page1.stdout, /^ {2}reportChars: 60000$/m);
  assert.match(page1.stdout, /^ {2}text \(first 600 of \d+ chars\):$/m);
  assert.match(page1.stdout, /^ {2}\| # Smoke report$/m);
  assert.match(page1.stdout, new RegExp(`^next: npm run smoke:live -- research result ${jobId} --offset 20000$`, 'm'));
  assert.match(page1.stdout, /^smoke:live research result: PASS$/m);

  const page3 = await run(['research', 'result', jobId, '--offset', '40000']);
  assert.equal(page3.code, 0, page3.all);
  assert.match(page3.stdout, new RegExp(`^smoke:live research result ${jobId} \\(offset 40000\\)$`, 'm'));
  assert.match(page3.stdout, /^ {2}truncated: false {2}totalChars: 60000 {2}offset: 40000 {2}nextOffset: null$/m);
  assert.doesNotMatch(page3.stdout, /^next:/m);
  assert.match(page3.stdout, /^smoke:live research result: PASS$/m);

  // A done job refuses a second import without --replace; the full isError payload is printed and the exit code is 1.
  const rejected = await run(['research', 'import', jobId, '--text-from-stdin'], STDIN_REPORT);
  assert.equal(rejected.code, 1, rejected.all);
  assert.match(rejected.stdout, new RegExp(`^smoke:live research import ${jobId} \\(text 10 chars from stdin\\)$`, 'm'));
  assert.match(
    rejected.stdout,
    new RegExp(`^research_import ${jobId}: isError after \\d+ ms: \\{"ok":false,"error":"ImportRejected",.*replace: true.*\\}$`, 'm'),
  );
  assert.match(rejected.stdout, /^smoke:live research import: FAIL$/m);
  assert.match(rejected.stderr, new RegExp(`^\\[server\\] \\[sidequest-mcp\\] research_import ${jobId}: ImportRejected$`, 'm'));

  const replaced = await run(['research', 'import', jobId, '--text-from-stdin', '--replace'], STDIN_REPORT);
  assert.equal(replaced.code, 0, replaced.all);
  assert.match(replaced.stdout, new RegExp(`^smoke:live research import ${jobId} \\(text 10 chars from stdin, replace\\)$`, 'm'));
  assert.match(replaced.stdout, /^ {2}status: done$/m);
  assert.match(replaced.stdout, /^ {2}reportChars: 10$/m);
  assert.match(replaced.stdout, /^ {2}meta: \{"importedFrom":"text","bytes":10\}$/m);
  assert.match(replaced.stdout, /^smoke:live research import: PASS$/m);

  const after = await run(['research', 'status', jobId]);
  assert.equal(after.code, 0, after.all);
  assert.match(after.stdout, /^ {2}status: done$/m);
  assert.match(after.stdout, /^ {2}finishedAt: \d{4}-\d{2}-\d{2}T[\d:.]+Z$/m);
  assert.match(after.stdout, /^ {2}source: claude-code$/m);
  assert.match(after.stdout, /^ {2}reportChars: 10$/m);

  const small = await run(['research', 'result', jobId]);
  assert.equal(small.code, 0, small.all);
  assert.match(small.stdout, /^ {2}truncated: false {2}totalChars: 10 {2}offset: 0 {2}nextOffset: null$/m);
  assert.match(small.stdout, new RegExp(`^ {2}\\| ${STDIN_REPORT}$`, 'm'));

  assert.equal(runs.length, 10);
  for (const r of runs) {
    assertNoAtToken(r);
    assertServerEchoClean(r);
    assert.ok(!r.all.includes(dir), `the scratch HOME must be printed as ~:\n${r.all}`);
  }
  assert.deepEqual(readdirSync(join(dir, 'sidequest-mcp', 'jobs')), [jobId]);
});

test('smoke-live: research status and result on an unknown job print the JobNotFound payload (jobs root under ~) and exit 1', async (t) => {
  const dir = scratch(t);
  for (const action of ['status', 'result'] as const) {
    const run = await runScript(['research', action, UNKNOWN_JOB], researchEnv(dir));
    assert.equal(run.code, 1, run.all);
    assert.match(
      run.stdout,
      new RegExp(`^research_${action} ${UNKNOWN_JOB}: isError after \\d+ ms: \\{"ok":false,"error":"JobNotFound",.*\\}$`, 'm'),
    );
    assert.match(run.stdout, /~\/sidequest-mcp\/jobs/);
    assert.ok(!run.all.includes(dir), `the jobs root in the fix text must be printed under ~:\n${run.all}`);
    assert.match(run.stdout, new RegExp(`^smoke:live research ${action}: FAIL$`, 'm'));
    assert.match(run.stderr, new RegExp(`^\\[server\\] \\[sidequest-mcp\\] research_${action} ${UNKNOWN_JOB}: JobNotFound$`, 'm'));
    assertNoAtToken(run);
    assertServerEchoClean(run);
  }
});

// ---------------------------------------------------------------------------
// e2e (S04, D029): the whole live acceptance in one run, driven offline by
// the three shims (codex, agy, pbcopy) on `<shims>:/bin`, never `/usr/bin`.
// TMPDIR is the scratch dir, so the script's `tmpdir()` (the parent of its
// `sidequest-e2e-*` work dir and of the server's `sidequest-ask-*` dirs) is
// under the test's control; XDG_STATE_HOME is the scratch dir too, so a job
// store there would prove the temp SIDEQUEST_STATE_DIR was NOT used.
// ---------------------------------------------------------------------------

/** The e2e ask prompt (scripts/smoke-live.ts DEFAULT_PROMPT) as both shims receive it: behind the server preamble (D047). */
const E2E_SENT_PROMPT = withPreamble('What is the latest stable release of Node.js and when was it published? Cite the source URL.');
const E2E_WORK_PREFIX = 'sidequest-e2e-';

/** The e2e environment: the clipboard shim PATH, healthy shims and a shim log in the scratch dir. */
function e2eEnv(dir: string, overrides: Record<string, string> = {}): Record<string, string> {
  return researchEnv(dir, { PATH: clipboardShimPath(), SHIM_MODE: 'ok', SHIM_LOG: join(dir, 'shim.log'), ...overrides });
}

/** The work dir is gone, no `sidequest-ask-*` dir is left, and the XDG job store was never created. */
function assertE2eCleanedUp(dir: string): void {
  const left = readdirSync(dir).filter((name) => name.startsWith(E2E_WORK_PREFIX) || name.startsWith('sidequest-ask-'));
  assert.deepEqual(left, [], `the e2e run must remove its temp dirs; left in ${dir}: ${left.join(', ')}`);
  assert.ok(
    !existsSync(join(dir, 'sidequest-mcp')),
    'the job store must land in the temp SIDEQUEST_STATE_DIR, never under XDG_STATE_HOME',
  );
}

test('smoke-live: e2e with healthy shims runs all nine legs to PASS (exit 0), pages the stand-in report, demos the three overrides, removes its work dir and prints no @ token', async (t) => {
  const dir = scratch(t);
  const run = await runScript(['e2e'], e2eEnv(dir));
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /^smoke:live e2e \(9 legs, work dir ~\/sidequest-e2e-[^/\s]+, ask client timeout 1500000 ms\)$/m);
  for (let n = 1; n <= 9; n += 1) {
    assert.match(run.stdout, new RegExp(`^== e2e ${n}/9 `, 'm'), `leg ${n} header missing:\n${run.stdout}`);
  }
  // 1. preflight (the shims are logged in; the agy shim has no `server status` branch)
  assert.match(run.stdout, /^preflight: PASS$/m);
  // 2. list_providers: five rows, config block
  assert.match(run.stdout, /^list_providers in \d+ ms: \{"ok":true,"config":\{"path":"~\/\.config\/sidequest-mcp\/config\.json","loaded":false\},"providers":\[/m);
  assert.match(run.stdout, /^config: \{"path":"~\/\.config\/sidequest-mcp\/config\.json","loaded":false\}$/m);
  // 3. both asks through askLeg, the same lines `ask` prints
  assert.match(run.stdout, /^ask codex-cli: ok in \d+ ms$/m);
  assert.match(run.stdout, /^ask gemini-cli: ok in \d+ ms$/m);
  assert.match(run.stdout, /^agy server status \(before\): exit 2$/m);
  assert.match(run.stdout, /^agy server status \(after\): exit 2$/m);
  assert.equal(run.stdout.match(/^ {2}cites URL: yes$/gm)?.length, 2, 'both shim answers cite a URL');
  // 4. the handoff loop, each call in a fresh server under the temp state dir
  assert.match(run.stdout, /^research_start chatgpt-app: ok in \d+ ms$/m);
  assert.match(run.stdout, /^ {2}status: awaiting-user$/m);
  assert.match(run.stdout, /^ {2}meta: \{"clipboard":"copied","jobDir":"~\/sidequest-e2e-[^/"]+\/state\/jobs\/j_[0-9a-f]{16}"\}$/m);
  assert.match(run.stdout, /^research_status j_[0-9a-f]{16}: ok in \d+ ms$/m);
  assert.match(run.stdout, /^research_import j_[0-9a-f]{16} \(path ~\/sidequest-e2e-[^/\s]+\/report\.md\): ok in \d+ ms$/m);
  assert.match(run.stdout, /^ {2}source: claude-code$/m);
  assert.match(run.stdout, /^ {2}reportChars: 60000$/m);
  assert.match(run.stdout, /^ {2}truncated: true {2}totalChars: 60000 {2}offset: 0 {2}nextOffset: 20000$/m);
  assert.match(run.stdout, /^ {2}truncated: true {2}totalChars: 60000 {2}offset: 20000 {2}nextOffset: 40000$/m);
  assert.match(run.stdout, /^ {2}truncated: false {2}totalChars: 60000 {2}offset: 40000 {2}nextOffset: null$/m);
  assert.match(run.stdout, /^report round trip: the 3 windows concatenate to the 60000-char report$/m);
  // 5. override A: the config file's outputCap 500 pages the same job at 500
  assert.match(run.stdout, /^ {2}truncated: true {2}totalChars: 60000 {2}offset: 0 {2}nextOffset: 500$/m);
  // 6. override B: SIDEQUEST_CODEX_BIN at a missing file fails only the codex row
  assert.match(run.stdout, /^ {2}codex-cli: ok false: configured codex path ~\/sidequest-e2e-[^/\s]+\/missing-codex is not an executable file \(SIDEQUEST_CODEX_BIN\); fix the path or unset it$/m);
  assert.match(run.stdout, /^ {2}gemini-cli: ok true: ready$/m);
  // 7. override C: six tools listed, then the ConfigError naming outputCap and the file
  assert.match(run.stdout, /^tools \(6\): ask, list_providers, research_import, research_result, research_start, research_status$/m);
  // The payload is JSON text, so the quotes around the bad value are escaped: `(got \"abc\")`.
  assert.match(run.stdout, /^list_providers \(isError\) after \d+ ms: \{"ok":false,"error":"ConfigError","message":"~\/sidequest-e2e-[^/\s]+\/config-bad\.json: outputCap [^"]*\\"abc\\"\)","fix":"fix outputCap in ~\/sidequest-e2e-[^/\s]+\/config-bad\.json or remove it"\}$/m);
  // 8. leftovers and survivors
  assert.match(run.stdout, /^leftovers: none \(sidequest-ask-\* in ~\)$/m);
  assert.match(run.stdout, /^survivors: none/m);
  // 9. cleanup, then the verdict
  assert.match(run.stdout, /^cleanup: removed ~\/sidequest-e2e-[^/\s]+$/m);
  assert.match(run.stdout, /^e2e: PASS$/m);
  assert.doesNotMatch(run.stdout, /e2e: FAIL|! FAIL/);
  assert.ok(!run.all.includes(dir), `the scratch HOME must be printed as ~:\n${run.all}`);
  assertNoAtToken(run);
  assertServerEchoClean(run);
  assertE2eCleanedUp(dir);
  // The pbcopy shim received exactly the wrapped prompt for the default brief, and both ask legs carried the server preamble.
  assert.equal(readFileSync(join(dir, 'shim.log.clip'), 'utf8'), wrapHandoffPrompt(handoffApp('chatgpt-app'), DEFAULT_BRIEF));
  const shimLog = readFileSync(join(dir, 'shim.log'), 'utf8');
  const agyAsk = shimLog.split('\n').filter((line) => line.startsWith('agy -p '));
  assert.equal(agyAsk.length, 1, `exactly one agy -p turn:\n${shimLog}`);
  assert.ok(agyAsk[0].startsWith(`agy -p ${E2E_SENT_PROMPT} --output-format json`), agyAsk[0]);
  const codexAsk = shimLog.split('\n').filter((line) => line.startsWith('codex exec '));
  assert.equal(codexAsk.length, 1, 'exactly one codex exec turn');
  assert.ok(codexAsk[0].endsWith(` -- ${E2E_SENT_PROMPT}`), codexAsk[0]);
  assert.equal(shimLog.split('\n').filter((line) => line.startsWith('pbcopy')).length, 1, 'exactly one clipboard write');
});

test('smoke-live: e2e with malformed ask shims fails both ask legs (exit 1), still runs the handoff loop and the override demos, and removes its work dir', async (t) => {
  const dir = scratch(t);
  const run = await runScript(['e2e'], e2eEnv(dir, { SHIM_ASK_MODE: 'malformed' }));
  assert.equal(run.code, 1, run.all);
  assert.match(run.stdout, /^preflight: PASS$/m);
  assert.match(run.stdout, /^ask codex-cli: isError after \d+ ms: \{"ok":false,/m);
  assert.match(run.stdout, /^ask gemini-cli: isError after \d+ ms: \{"ok":false,/m);
  assert.match(run.stdout, /^ {2}! FAIL ask codex-cli: not ok after \d+ ms/m);
  // The later legs still ran.
  assert.match(run.stdout, /^research_start chatgpt-app: ok in \d+ ms$/m);
  assert.match(run.stdout, /^ {2}truncated: false {2}totalChars: 60000 {2}offset: 40000 {2}nextOffset: null$/m);
  assert.match(run.stdout, /^ {2}truncated: true {2}totalChars: 60000 {2}offset: 0 {2}nextOffset: 500$/m);
  assert.match(run.stdout, /^ {2}codex-cli: ok false: configured codex path /m);
  assert.match(run.stdout, /"error":"ConfigError"/);
  assert.match(run.stdout, /^cleanup: removed ~\/sidequest-e2e-[^/\s]+$/m);
  assert.match(run.stdout, /^e2e: FAIL ask codex-cli: not ok after \d+ ms/m);
  assert.match(run.stdout, /^e2e: FAIL ask gemini-cli: not ok after \d+ ms/m);
  assert.match(run.stdout, /^e2e: FAIL \(2 failure\(s\)\)$/m);
  assert.doesNotMatch(run.stdout, /^e2e: PASS$/m);
  assert.ok(!run.all.includes(dir), `the scratch HOME must be printed as ~:\n${run.all}`);
  assertNoAtToken(run);
  assertServerEchoClean(run);
  assertE2eCleanedUp(dir);
});

test('smoke-live: e2e with extra arguments is a usage error (exit 2) before anything is spawned, and the usage lists e2e', async (t) => {
  const run = await runScript(['e2e', 'extra'], scriptEnv(scratch(t)));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /^e2e takes no arguments, got \["extra"\]$/m);
  assert.match(run.stderr, /^ {7}npm run smoke:live -- e2e$/m);
  assert.match(run.stderr, /^ {2}e2e runs preflight, the provider list, ask codex-cli and ask gemini-cli /m);
  assert.match(run.stderr, /SIDEQUEST_CLIPBOARD=0/);
  assert.doesNotMatch(run.stderr, /npm run smoke:live (?!-- )/, 'every usage line must put -- after smoke:live');
  assert.equal(run.stdout, '', 'nothing may reach stdout (no server, no work dir) on a usage error');
  assertNoAtToken(run);
});
