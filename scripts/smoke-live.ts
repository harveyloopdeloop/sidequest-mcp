#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/**
 * Manual live acceptance for the dev machine (R016). Never part of `npm test`
 * (the test glob is `test/**\/*.test.ts`; test/package.test.ts pins it) and
 * never run in CI.
 *
 *   npm run smoke:live -- preflight
 *   npm run smoke:live -- ask [codex-cli|gemini-cli|all] [prompt...]
 *   npm run smoke:live -- research start <chatgpt-app|gemini-app|claude-app> [brief...]
 *   npm run smoke:live -- research status <jobId>
 *   npm run smoke:live -- research import <jobId> --path <file> | --text-from-stdin [--replace]
 *   npm run smoke:live -- research result <jobId> [--offset N]
 *   npm run smoke:live -- e2e
 *   The `--` ends npm's own option parsing: without it npm 11 warns "Unknown cli config" and drops
 *   --path, --text-from-stdin, --replace and --offset before they reach this script, so every printed
 *   command (the usage and the `next:` hint) carries it.
 *
 * `e2e` (S04, D029) is the whole live acceptance in one run, nine legs:
 * `preflight`; `list_providers` (five rows, both CLIs ok with a resolved
 * path, the three apps ready, every row enabled); `ask codex-cli` and `ask
 * gemini-cli` (one real turn each, both on the same prompt; the server itself
 * prepends its headless preamble); the handoff loop under a temp `SIDEQUEST_STATE_DIR`
 * (`research_start` chatgpt-app, `research_status`, `research_import` of a
 * labelled 60 000-character stand-in report by path, `research_result` paged
 * to `nextOffset: null`, every call in a fresh server process); three
 * quota-free config-override demos (a file with `outputCap: 500`,
 * `SIDEQUEST_CODEX_BIN` pointing at a missing file, a file with an invalid
 * value that must fail at the first tool call naming `outputCap`); the
 * leftover and survivor checks; and the removal of the temp work dir in a
 * `finally`. It ends with `e2e: PASS` (exit 0) or one `e2e: FAIL <leg>:
 * <reason>` line per failure and `e2e: FAIL (<n> failure(s))` (exit 1). Bare
 * `npm run smoke:live` keeps exiting 2 so quota is never spent by accident.
 *
 * `research ...` drives the handoff loop (S03, R004): each subcommand is one
 * research_* call in a FRESH server process with the real environment, so
 * `import` and `result` prove the on-disk job store survives a restart. No
 * CLI is involved there: no status checks, no survivor scan, no leftover
 * line; the clipboard is written (best effort, by the server) but never read.
 *
 * `preflight` reports whether the real `codex` and `agy` are installed and
 * logged in, prints `agy server status`, and lists `sidequest-ask-*` leftovers
 * in the temp dir; it exits 0 only when both CLIs are logged in and nothing is
 * left over. `ask` spawns the BUILT server (`dist/index.js`) through the
 * official SDK client with the real environment (the one place the env is
 * passed through unchanged: the CLIs need the real HOME and PATH), calls
 * `list_providers` and `ask` per provider with a 15 minute client timeout, and
 * records what the UAT needs: elapsed ms, `truncated`, `totalChars`,
 * `nextOffset`, `meta`, the first 600 chars of the answer, whether it cites a
 * URL, `agy server status` before and after (gemini-cli), temp-dir leftovers
 * and CLI processes that survived the run.
 *
 * Posture: every process is started from an argument array with `shell: false`;
 * no credential file is read; every printed line goes through `redact`, which
 * replaces the home directory with `~` and every `\S+@\S+` token (account
 * emails) with `<redacted>`; the status checks run with all stdio ignored.
 * Node >= 22.18 runs this file directly (type stripping): no enums, no
 * parameter properties, type-only imports stay type-only.
 */

const DIST_INDEX = fileURLToPath(new URL('../dist/index.js', import.meta.url));
/** Prefix of the temp working directory the server creates for every `ask` (src/providers/cli-ask.ts). */
const ASK_CWD_PREFIX = 'sidequest-ask-';
/** SIGKILL for a status command that has not ended by then. */
const STATUS_TIMEOUT_MS = 10_000;
/** Client-side timeout for one `ask`; the SDK default is 60 s and agy alone takes about 90 s. */
const ASK_TIMEOUT_MS = 15 * 60_000;
/** How much of the answer is printed. */
const PREVIEW_CHARS = 600;
const DEFAULT_PROMPT =
  'What is the latest stable release of Node.js and when was it published? Cite the source URL.';
const DEFAULT_BRIEF = 'What changed in the Node.js release schedule in 2026? Cite sources.';

const PROVIDERS = ['codex-cli', 'gemini-cli'] as const;
type Provider = (typeof PROVIDERS)[number];
type Selection = Provider | 'all';

function isSelection(value: string): value is Selection {
  return value === 'all' || (PROVIDERS as readonly string[]).includes(value);
}

/** The app providers with `research` (src/providers/handoff.ts HANDOFF_APPS). */
const RESEARCH_PROVIDERS = ['chatgpt-app', 'gemini-app', 'claude-app'] as const;
type ResearchProvider = (typeof RESEARCH_PROVIDERS)[number];
type ResearchAction = 'start' | 'status' | 'import' | 'result';

function isResearchProvider(value: string): value is ResearchProvider {
  return (RESEARCH_PROVIDERS as readonly string[]).includes(value);
}

/** Job ids as `research_start` returns them (src/jobs/store.ts JOB_ID_PATTERN); anything else is a usage error. */
const JOB_ID_PATTERN = /^j_[0-9a-f]{16}$/;
/** Client-side timeout for one research call; the tools only touch the local store. */
const RESEARCH_TIMEOUT_MS = 60_000;
/** How much of the wrapped prompt `research start` prints. */
const PROMPT_PREVIEW_CHARS = 400;
/** How much of the prompt `research status` (and a not-yet-done `result`) prints. */
const STATUS_PROMPT_CHARS = 200;

// ---------------------------------------------------------------------------
// Output: every line printed by this script passes through `redact`.
// ---------------------------------------------------------------------------

const HOME = homedir();

/** Home directory to `~`, then every `something@something` token to `<redacted>`. */
function redact(text: string): string {
  const noHome = HOME.length > 1 ? text.split(HOME).join('~') : text;
  return noHome.replace(/\S+@\S+/g, '<redacted>');
}

function out(line: string): void {
  process.stdout.write(`${redact(line)}\n`);
}

function err(line: string): void {
  process.stderr.write(`${redact(line)}\n`);
}

function usage(): void {
  err('usage: npm run smoke:live -- preflight');
  err('       npm run smoke:live -- ask [codex-cli|gemini-cli|all] [prompt...]');
  err('       npm run smoke:live -- research start <chatgpt-app|gemini-app|claude-app> [brief...]');
  err('       npm run smoke:live -- research status <jobId>');
  err('       npm run smoke:live -- research import <jobId> --path <file> | --text-from-stdin [--replace]');
  err('       npm run smoke:live -- research result <jobId> [--offset N]');
  err('       npm run smoke:live -- e2e');
  err(`  default provider: all; default prompt: ${DEFAULT_PROMPT}`);
  err(`  default brief: ${DEFAULT_BRIEF}`);
  err('  preflight exits 0 only when codex and agy are installed and logged in and no sidequest-ask-* dir is left in the temp dir;');
  err('  ask exits 1 on any isError result, leftover temp dir or surviving CLI process; unknown usage exits 2.');
  err('  research subcommands each start a fresh server process and exit 1 on an isError result; a jobId must match j_<16 hex chars>.');
  err(
    '  e2e runs preflight, the provider list, ask codex-cli and ask gemini-cli (spends one codex and one agy turn), the handoff loop under a temp state dir with a file-imported stand-in report, and three config-override demos; it writes the handoff prompt to the macOS clipboard (set SIDEQUEST_CLIPBOARD=0 to keep the clipboard), job files go to a temp dir that is removed; exits 1 on any failure.',
  );
}

/** Print `line`, then the usage; the exit code of every usage error. */
function usageError(line: string): number {
  err(line);
  usage();
  return 2;
}

function message(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Processes: argument arrays only, never a shell.
// ---------------------------------------------------------------------------

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: string;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  /** `true` pipes stdout and stderr into the result; `false` ignores every stdio stream. */
  capture: boolean;
  timeoutMs: number;
}

/** Run `path argv...` with the script's own environment; SIGKILL after `timeoutMs`. */
function runArgv(path: string, argv: readonly string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const result: RunResult = { code: null, signal: null, timedOut: false, stdout: '', stderr: '' };
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(path, [...argv], {
        shell: false,
        stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
        windowsHide: true,
      });
    } catch (e) {
      result.spawnError = (e as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      settle();
      return;
    }
    const timer = setTimeout(() => {
      result.timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      result.stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      result.stderr += chunk.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      result.spawnError = (e as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      settle();
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      result.code = code;
      result.signal = signal;
      settle();
    });
  });
}

function describeEnd(r: RunResult, timeoutMs: number): string {
  if (r.spawnError !== undefined) return `could not start (${r.spawnError})`;
  if (r.timedOut) return `timed out after ${timeoutMs} ms (SIGKILL)`;
  if (r.code !== null) return `exit ${r.code}`;
  return `signal ${r.signal ?? 'unknown'}`;
}

/** First executable regular file named `name` on `process.env.PATH`, walked entry by entry. */
function findOnPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here; next PATH entry
    }
  }
  return undefined;
}

/** `sidequest-ask-*` entries in the temp dir, sorted; empty when the dir cannot be read. */
function leftovers(): string[] {
  try {
    return readdirSync(tmpdir())
      .filter((name) => name.startsWith(ASK_CWD_PREFIX))
      .sort();
  } catch {
    return [];
  }
}

function leftoverLine(left: string[]): string {
  return left.length === 0
    ? `leftovers: none (${ASK_CWD_PREFIX}* in ${tmpdir()})`
    : `leftovers: ${left.length} ${ASK_CWD_PREFIX}* in ${tmpdir()}: ${left.join(', ')}`;
}

// ---------------------------------------------------------------------------
// CLI status (never starts a login flow)
// ---------------------------------------------------------------------------

interface CliCheck {
  bin: 'codex' | 'agy';
  statusArgv: readonly string[];
}

const CLI_CHECKS: readonly CliCheck[] = [
  { bin: 'codex', statusArgv: ['login', 'status'] },
  { bin: 'agy', statusArgv: ['login', '--status'] },
];

interface CliState {
  ok: boolean;
  line: string;
}

/** One of: missing, logged in, not logged in, installed (status inconclusive). Output is never read. */
async function cliState(check: CliCheck, path: string | undefined): Promise<CliState> {
  const { bin, statusArgv } = check;
  if (path === undefined) return { ok: false, line: `${bin}: missing (not on PATH)` };
  const command = `${bin} ${statusArgv.join(' ')}`;
  const r = await runArgv(path, statusArgv, { capture: false, timeoutMs: STATUS_TIMEOUT_MS });
  if (r.spawnError === undefined && !r.timedOut && r.code === 0) {
    return { ok: true, line: `${bin}: logged in (${path})` };
  }
  if (r.spawnError === undefined && !r.timedOut && r.code === 1) {
    return { ok: false, line: `${bin}: not logged in (${path}; ${command} exited 1)` };
  }
  return {
    ok: false,
    line: `${bin}: installed at ${path} but ${command} ${describeEnd(r, STATUS_TIMEOUT_MS)}`,
  };
}

/** Print `agy server status` (stdout `|`, stderr `!`), redacted; skipped when agy is missing. */
async function agyServerStatus(agyPath: string | undefined, label: string): Promise<void> {
  if (agyPath === undefined) {
    out(`agy server status (${label}): skipped (agy missing)`);
    return;
  }
  const r = await runArgv(agyPath, ['server', 'status'], { capture: true, timeoutMs: STATUS_TIMEOUT_MS });
  out(`agy server status (${label}): ${describeEnd(r, STATUS_TIMEOUT_MS)}`);
  for (const line of r.stdout.split('\n')) if (line.trim().length > 0) out(`  | ${line}`);
  for (const line of r.stderr.split('\n')) if (line.trim().length > 0) out(`  ! ${line}`);
}

// ---------------------------------------------------------------------------
// Surviving CLI processes: `ps` before and after, argv only.
// ---------------------------------------------------------------------------

interface PsLine {
  pid: number;
  line: string;
}

const PS_ARGV = ['-axo', 'pid,pgid,command'] as const;
const CLI_PROCESS = /codex|antigravity/i;

/**
 * Lines of `ps -axo pid,pgid,command` that name a CLI, minus `ps` itself and
 * this script's own command chain. A `ps` that fails is reported, so an empty
 * list is never mistaken for a clean machine.
 */
async function cliProcesses(label: string): Promise<PsLine[]> {
  const ps = findOnPath('ps') ?? '/bin/ps';
  const r = await runArgv(ps, PS_ARGV, { capture: true, timeoutMs: STATUS_TIMEOUT_MS });
  if (r.spawnError !== undefined || r.timedOut || r.code !== 0) {
    out(`ps (${label}): ${describeEnd(r, STATUS_TIMEOUT_MS)}; the survivor check is incomplete`);
  }
  const rows: PsLine[] = [];
  for (const raw of r.stdout.split('\n')) {
    const line = raw.trim();
    if (line.length === 0 || !CLI_PROCESS.test(line)) continue;
    if (line.includes(PS_ARGV.join(' '))) continue; // the ps we just ran
    if (line.includes('smoke-live') || line.includes('smoke:live')) continue; // npm -> sh -> node of this run
    const pid = Number.parseInt(line, 10);
    if (Number.isNaN(pid) || pid === process.pid) continue;
    rows.push({ pid, line });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function preflight(): Promise<number> {
  const failures: string[] = [];
  const paths = new Map(CLI_CHECKS.map((check) => [check.bin, findOnPath(check.bin)] as const));
  const states = await Promise.all(CLI_CHECKS.map((check) => cliState(check, paths.get(check.bin))));
  for (const state of states) {
    out(state.line);
    if (!state.ok) failures.push(state.line);
  }
  await agyServerStatus(paths.get('agy'), 'preflight');
  const left = leftovers();
  const line = leftoverLine(left);
  out(line);
  if (left.length > 0) failures.push(line);
  if (failures.length === 0) {
    out('preflight: PASS');
    return 0;
  }
  for (const failure of failures) out(`preflight: FAIL ${failure}`);
  return 1;
}

/** The text of the result's first text block, or the whole result as JSON. */
function textOf(result: { content?: unknown }): string {
  const first = Array.isArray(result.content) ? (result.content[0] as unknown) : undefined;
  if (isRecord(first) && first.type === 'text' && typeof first.text === 'string') return first.text;
  return JSON.stringify(result);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The built server over stdio: the one place the real environment is passed
// through unchanged (the CLIs need the real HOME and PATH).
// ---------------------------------------------------------------------------

/** The real environment, string values only. */
function realEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') env[key] = value;
  return env;
}

/**
 * A transport for one fresh server process with the real environment plus
 * `extraEnv` on top (the e2e override legs set `SIDEQUEST_STATE_DIR`,
 * `SIDEQUEST_CONFIG` or `SIDEQUEST_CODEX_BIN` this way); `realEnv` stays the
 * only place `process.env` is read for a server.
 */
function serverTransport(extraEnv: Record<string, string> = {}): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX],
    env: { ...realEnv(), ...extraEnv },
    stderr: 'pipe',
  });
}

/**
 * Echo the server's stderr line by line (redacted) as `[server] ...`, so a
 * token split across chunks is still caught; `flush` prints a trailing
 * partial line once the server has ended.
 */
function echoServerStderr(transport: StdioClientTransport): { flush: () => void } {
  let pending = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    pending += chunk.toString();
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) err(`[server] ${line}`);
  });
  return {
    flush: (): void => {
      if (pending.length > 0) err(`[server] ${pending}`);
      pending = '';
    },
  };
}

/**
 * Spawn the built server (real environment plus `extraEnv`), connect the SDK
 * client, run `fn`, then close the client (which ends the server) and flush
 * its stderr echo. Every research subcommand and every e2e server leg is one
 * such session, so a job started in one run is read back by a fresh process
 * in the next.
 */
async function withServer<T>(fn: (client: Client) => Promise<T>, extraEnv: Record<string, string> = {}): Promise<T> {
  const transport = serverTransport(extraEnv);
  const serverStderr = echoServerStderr(transport);
  const client = new Client({ name: 'sidequest-smoke-live', version: '0.0.0' });
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch((e: unknown) => err(`client.close: ${message(e)}`));
    serverStderr.flush();
  }
}

interface AskLegResult {
  /** `true` only for a non-isError result whose payload says `ok: true`. */
  ok: boolean;
  elapsedMs: number;
  /** Whether the answer text contains an `http://` or `https://` URL. */
  citesUrl: boolean;
}

/**
 * One `ask` call on an open client, printed the way the UAT reads it: `agy
 * server status` before and after for gemini-cli, then `ask <provider>: ok in
 * N ms` with `truncated` / `totalChars` / `nextOffset`, `meta`, `cites URL`
 * and the first PREVIEW_CHARS of the answer, or the full (redacted) isError
 * payload or client error. Shared by `ask` and `e2e`; never throws.
 */
async function askLeg(
  client: Client,
  provider: Provider,
  prompt: string,
  agyPath: string | undefined,
): Promise<AskLegResult> {
  const leg: AskLegResult = { ok: false, elapsedMs: 0, citesUrl: false };
  if (provider === 'gemini-cli') await agyServerStatus(agyPath, 'before');
  const started = performance.now();
  try {
    const result = await client.callTool(
      { name: 'ask', arguments: { provider, prompt } },
      { timeout: ASK_TIMEOUT_MS },
    );
    leg.elapsedMs = Math.round(performance.now() - started);
    const text = textOf(result);
    const payload = parseJson(text);
    if (result.isError === true || !isRecord(payload) || payload.ok !== true) {
      out(`ask ${provider}: isError after ${leg.elapsedMs} ms: ${text}`);
    } else {
      const answer = typeof payload.text === 'string' ? payload.text : '';
      leg.ok = true;
      leg.citesUrl = /https?:\/\//.test(answer);
      out(`ask ${provider}: ok in ${leg.elapsedMs} ms`);
      out(`  truncated: ${String(payload.truncated)}  totalChars: ${String(payload.totalChars)}  nextOffset: ${String(payload.nextOffset)}`);
      out(`  meta: ${JSON.stringify(payload.meta)}`);
      out(`  cites URL: ${leg.citesUrl ? 'yes' : 'no'}`);
      out(`  text (first ${PREVIEW_CHARS} of ${answer.length} chars):`);
      for (const line of answer.slice(0, PREVIEW_CHARS).split('\n')) out(`  | ${line}`);
    }
  } catch (e) {
    leg.elapsedMs = Math.round(performance.now() - started);
    out(`ask ${provider}: client error after ${leg.elapsedMs} ms: ${message(e)}`);
  }
  if (provider === 'gemini-cli') await agyServerStatus(agyPath, 'after');
  return leg;
}

async function ask(selection: Selection, prompt: string): Promise<number> {
  if (!existsSync(DIST_INDEX)) {
    err(`${DIST_INDEX} is missing: run npm run build first`);
    return 1;
  }
  const transport = serverTransport();
  const serverStderr = echoServerStderr(transport);

  const client = new Client({ name: 'sidequest-smoke-live', version: '0.0.0' });
  const providers: Provider[] = selection === 'all' ? [...PROVIDERS] : [selection];
  const agyPath = findOnPath('agy');
  const baseline = await cliProcesses('baseline');
  let failed = false;

  out(`smoke:live ask ${selection} (${providers.length} provider(s), client timeout ${ASK_TIMEOUT_MS} ms, prompt ${prompt.length} chars)`);
  out(`server: ${process.execPath} ${DIST_INDEX}`);
  if (baseline.length > 0) {
    out(`pre-existing CLI processes (ignored by the survivor check): ${baseline.length}`);
    for (const row of baseline) out(`  ~ ${row.line}`);
  }

  try {
    await client.connect(transport);
    const list = await client.callTool({ name: 'list_providers', arguments: {} });
    out(`list_providers${list.isError === true ? ' (isError)' : ''}: ${textOf(list)}`);
    if (list.isError === true) failed = true;

    for (const provider of providers) {
      out('');
      out(`== ask ${provider} ==`);
      const leg = await askLeg(client, provider, prompt, agyPath);
      if (!leg.ok) failed = true;
    }
  } catch (e) {
    failed = true;
    err(`smoke:live ask: ${message(e)}`);
  } finally {
    await client.close().catch((e: unknown) => err(`client.close: ${message(e)}`));
    serverStderr.flush();
  }

  out('');
  const left = leftovers();
  out(leftoverLine(left));
  if (left.length > 0) failed = true;

  const before = new Set(baseline.map((row) => row.pid));
  const survivors = (await cliProcesses('after')).filter((row) => !before.has(row.pid));
  if (survivors.length === 0) {
    out('survivors: none (no new codex/antigravity process after the run)');
  } else {
    failed = true;
    out(`survivors: ${survivors.length} new codex/antigravity process(es) after the run:`);
    for (const row of survivors) out(`  ! ${row.line}`);
  }

  out(failed ? 'smoke:live ask: FAIL' : 'smoke:live ask: PASS');
  return failed ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Research by handoff (S03): one research_* call per fresh server process.
// ---------------------------------------------------------------------------

interface ToolCall {
  elapsedMs: number;
  /** The result's text block, already redacted by the server; `redact` runs again on print. */
  text: string;
  payload: Record<string, unknown> | undefined;
  /** `true` only for a non-isError result whose payload says `ok: true`. */
  ok: boolean;
  /** The result's own `isError` flag (an isError payload is `{ ok: false, error, message, fix }`). */
  isError: boolean;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<ToolCall> {
  const started = performance.now();
  const result = await client.callTool({ name, arguments: args }, { timeout: RESEARCH_TIMEOUT_MS });
  const elapsedMs = Math.round(performance.now() - started);
  const text = textOf(result);
  const parsed = parseJson(text);
  const payload = isRecord(parsed) ? parsed : undefined;
  const isError = result.isError === true;
  return { elapsedMs, text, payload, ok: !isError && payload?.ok === true, isError };
}

/**
 * One tool call printed as `<tool> <subject>: ok in N ms` (the payload is
 * returned) or `<tool> <subject>: isError after N ms: <text>` (undefined).
 */
async function reportedCall(
  client: Client,
  tool: string,
  subject: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const call = await callTool(client, tool, args);
  if (!call.ok || call.payload === undefined) {
    out(`${tool} ${subject}: isError after ${call.elapsedMs} ms: ${call.text}`);
    return undefined;
  }
  out(`${tool} ${subject}: ok in ${call.elapsedMs} ms`);
  return call.payload;
}

/** `  key: value` for each of `keys` present in the payload, in that order (objects and numbers as JSON). */
function showFields(payload: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined) continue;
    out(`  ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
}

/** `  <label> (first N of M chars):` followed by the first N chars as `  | ` lines. */
function showPreview(label: string, text: string, chars: number): void {
  out(`  ${label} (first ${chars} of ${text.length} chars):`);
  for (const line of text.slice(0, chars).split('\n')) out(`  | ${line}`);
}

/** A status-like payload: the job fields, then at most STATUS_PROMPT_CHARS of the prompt. */
function showJob(payload: Record<string, unknown>): void {
  showFields(payload, ['jobId', 'status', 'createdAt', 'finishedAt', 'source', 'reportChars', 'appUrl']);
  if (typeof payload.prompt === 'string') showPreview('prompt', payload.prompt, STATUS_PROMPT_CHARS);
}

/**
 * One research tool call in a fresh server process. Prints `<tool> <subject>:
 * ok in N ms` and hands the payload to `show`, or the full (redacted)
 * isError payload or client error; the closing line is
 * `smoke:live research <action>: PASS|FAIL`, PASS when `pass(payload)` holds.
 */
async function researchCall(
  action: ResearchAction,
  tool: string,
  subject: string,
  args: Record<string, unknown>,
  show: (payload: Record<string, unknown>) => void,
  pass: (payload: Record<string, unknown>) => boolean = () => true,
): Promise<number> {
  if (!existsSync(DIST_INDEX)) {
    err(`${DIST_INDEX} is missing: run npm run build first`);
    return 1;
  }
  out(`server: ${process.execPath} ${DIST_INDEX}`);
  let passed = false;
  const started = performance.now();
  try {
    await withServer(async (client) => {
      const payload = await reportedCall(client, tool, subject, args);
      if (payload === undefined) return;
      show(payload);
      passed = pass(payload);
    });
  } catch (e) {
    out(`${tool} ${subject}: client error after ${Math.round(performance.now() - started)} ms: ${message(e)}`);
  }
  out(`smoke:live research ${action}: ${passed ? 'PASS' : 'FAIL'}`);
  return passed ? 0 : 1;
}

function researchStart(provider: ResearchProvider, brief: string): Promise<number> {
  out(`smoke:live research start ${provider} (brief ${brief.length} chars, client timeout ${RESEARCH_TIMEOUT_MS} ms)`);
  return researchCall(
    'start',
    'research_start',
    provider,
    { provider, brief },
    (payload) => {
      showFields(payload, ['jobId', 'status', 'appUrl', 'meta']);
      showPreview('prompt', typeof payload.prompt === 'string' ? payload.prompt : '', PROMPT_PREVIEW_CHARS);
    },
    (payload) => payload.status === 'awaiting-user',
  );
}

function researchStatus(jobId: string): Promise<number> {
  out(`smoke:live research status ${jobId}`);
  return researchCall('status', 'research_status', jobId, { jobId }, showJob);
}

interface ImportFlags {
  path?: string;
  textFromStdin: boolean;
  replace: boolean;
}

/** `--path <file> | --text-from-stdin [--replace]`, from the argv array only; a string is the usage error. */
function parseImportFlags(flags: readonly string[]): ImportFlags | string {
  const parsed: ImportFlags = { textFromStdin: false, replace: false };
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === '--path') {
      const value = flags[i + 1];
      if (value === undefined || value.startsWith('--')) return '--path needs a file argument';
      if (parsed.path !== undefined) return '--path given twice';
      parsed.path = value;
      i += 1;
    } else if (flag === '--text-from-stdin') {
      parsed.textFromStdin = true;
    } else if (flag === '--replace') {
      parsed.replace = true;
    } else {
      return `unknown research import flag ${JSON.stringify(flag)}`;
    }
  }
  if ((parsed.path !== undefined) === parsed.textFromStdin) {
    return 'research import needs exactly one of --path <file> or --text-from-stdin';
  }
  return parsed;
}

function researchImport(jobId: string, flags: ImportFlags): Promise<number> {
  const args: Record<string, unknown> = { jobId };
  let how: string;
  if (flags.path !== undefined) {
    // Passed through unchanged (absolute or ~/...): the server resolves and checks it.
    args.path = flags.path;
    how = `path ${flags.path}`;
  } else {
    if (process.stdin.isTTY) err('reading the report from stdin until EOF (Ctrl-D)');
    const text = readFileSync(0, 'utf8');
    args.text = text;
    how = `text ${text.length} chars from stdin`;
  }
  if (flags.replace) args.replace = true;
  out(`smoke:live research import ${jobId} (${how}${flags.replace ? ', replace' : ''})`);
  return researchCall(
    'import',
    'research_import',
    jobId,
    args,
    (payload) => showFields(payload, ['status', 'source', 'reportChars', 'meta']),
    (payload) => payload.status === 'done',
  );
}

/** `[--offset N]`: undefined when absent, the integer when given; a string is the usage error. */
function parseOffset(flags: readonly string[]): number | undefined | string {
  if (flags.length === 0) return undefined;
  if (flags.length !== 2 || flags[0] !== '--offset') {
    return `research result takes only [--offset N], got ${JSON.stringify(flags)}`;
  }
  const value = flags[1];
  if (!/^\d+$/.test(value)) return `--offset needs a non-negative integer, got ${JSON.stringify(value)}`;
  return Number.parseInt(value, 10);
}

function researchResult(jobId: string, offset: number | undefined): Promise<number> {
  const args: Record<string, unknown> = { jobId };
  if (offset !== undefined) args.offset = offset;
  out(`smoke:live research result ${jobId}${offset === undefined ? '' : ` (offset ${offset})`}`);
  return researchCall('result', 'research_result', jobId, args, (payload) => {
    if (typeof payload.text !== 'string') {
      // Not done yet: the server answers like research_status so the handoff can be relayed again.
      showJob(payload);
      return;
    }
    out(
      `  truncated: ${String(payload.truncated)}  totalChars: ${String(payload.totalChars)}  offset: ${String(payload.offset)}  nextOffset: ${String(payload.nextOffset)}`,
    );
    showFields(payload, ['status', 'source', 'reportChars']);
    showPreview('text', payload.text, PREVIEW_CHARS);
    if (typeof payload.nextOffset === 'number') {
      out(`next: npm run smoke:live -- research result ${jobId} --offset ${payload.nextOffset}`);
    }
  });
}

/** `research <start|status|import|result> ...`; every argument check happens before any process starts. */
async function research(rest: readonly string[]): Promise<number> {
  const [action, ...args] = rest;
  if (action === 'start') {
    const provider = args[0];
    if (provider === undefined || !isResearchProvider(provider)) {
      return usageError(`unknown research provider ${JSON.stringify(provider ?? '')}`);
    }
    const brief = args.slice(1).join(' ');
    return researchStart(provider, brief.length > 0 ? brief : DEFAULT_BRIEF);
  }
  if (action === 'status' || action === 'import' || action === 'result') {
    const jobId = args[0];
    if (jobId === undefined || !JOB_ID_PATTERN.test(jobId)) {
      return usageError(`research ${action} needs a jobId of the form j_<16 hex chars>, got ${JSON.stringify(jobId ?? '')}`);
    }
    const flags = args.slice(1);
    if (action === 'status') {
      if (flags.length > 0) return usageError(`research status takes only the jobId, got ${JSON.stringify(flags)}`);
      return researchStatus(jobId);
    }
    if (action === 'import') {
      const parsed = parseImportFlags(flags);
      if (typeof parsed === 'string') return usageError(parsed);
      return researchImport(jobId, parsed);
    }
    const offset = parseOffset(flags);
    if (typeof offset === 'string') return usageError(offset);
    return researchResult(jobId, offset);
  }
  return usageError(
    action === undefined
      ? 'research needs a subcommand: start, status, import or result'
      : `unknown research subcommand ${JSON.stringify(action)}`,
  );
}

// ---------------------------------------------------------------------------
// e2e (S04, D029): the whole live acceptance in one run, nine legs, with the
// temp work dir removed in a `finally`.
// ---------------------------------------------------------------------------

/** Length of the stand-in report: three windows at the default `outputCap`, so paging ends with `nextOffset: null`. */
const E2E_REPORT_CHARS = 60000;
/** The default `outputCap` (src/config.ts DEFAULT_CONFIG), which pages the report at 0, 20000 and 40000. */
const E2E_PAGE_CHARS = 20000;
/** `outputCap` written to the e2e config file for override demo A. */
const E2E_CAP = 500;
/** Prefix of the temp work dir (`state/`, `report.md`, `config-cap.json`, `config-bad.json` live in it). */
const E2E_WORK_PREFIX = 'sidequest-e2e-';
const E2E_LEGS = 9;
/** First line of the stand-in report: labelled so an imported job can never be mistaken for a real result. */
const E2E_REPORT_HEADING = '# sidequest-mcp smoke:live e2e stand-in report (not a real Deep Research result)';
/** The env override demo B sets (src/config.ts ENV_CODEX_BIN). */
const ENV_CODEX_BIN = 'SIDEQUEST_CODEX_BIN';
/** The env override that points the server at a config file (src/config.ts ENV_CONFIG). */
const ENV_CONFIG = 'SIDEQUEST_CONFIG';
/** The env override that places the job store (src/config.ts ENV_STATE_DIR). */
const ENV_STATE_DIR = 'SIDEQUEST_STATE_DIR';
/** Where `capOutput` appends its notice; a window is the text before it (test/ask.stdio.test.ts splits the same way). */
const TRUNCATION_NOTICE = '\n[truncated:';

/** The heading, then repeated filler lines, cut to exactly `chars` characters. */
function buildStandInReport(chars: number): string {
  const filler = 'Filler line so the report can be paged through research_result; it carries no findings.\n';
  let report = `${E2E_REPORT_HEADING}\n`;
  while (report.length < chars) report += filler;
  return report.slice(0, chars);
}

interface E2eFailure {
  leg: string;
  reason: string;
}

/** `  truncated: ...  totalChars: ...  offset: ...  nextOffset: ...` of a paged payload. */
function pagingLine(payload: Record<string, unknown>): string {
  return `  truncated: ${String(payload.truncated)}  totalChars: ${String(payload.totalChars)}  offset: ${String(payload.offset)}  nextOffset: ${String(payload.nextOffset)}`;
}

/** The `providers` rows of a `list_providers` payload, keyed by id (rows that are not objects are dropped). */
function providerRows(payload: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const rows = Array.isArray(payload.providers) ? payload.providers.filter(isRecord) : [];
  return new Map(rows.map((row) => [String(row.id), row] as const));
}

async function e2e(): Promise<number> {
  if (!existsSync(DIST_INDEX)) {
    err(`${DIST_INDEX} is missing: run npm run build first`);
    return 1;
  }
  const failures: E2eFailure[] = [];
  const fail = (leg: string, reason: string): void => {
    failures.push({ leg, reason });
    out(`  ! FAIL ${leg}: ${reason}`);
  };
  /** Print the leg header, run `body`; an exception is that leg's failure, and the next leg still runs. */
  const runLeg = async (n: number, title: string, leg: string, body: () => Promise<void>): Promise<void> => {
    out('');
    out(`== e2e ${n}/${E2E_LEGS} ${title} ==`);
    try {
      await body();
    } catch (e) {
      fail(leg, `error: ${message(e)}`);
    }
  };

  const work = mkdtempSync(join(tmpdir(), E2E_WORK_PREFIX));
  const stateDir = join(work, 'state');
  const reportPath = join(work, 'report.md');
  const configCap = join(work, 'config-cap.json');
  const configBad = join(work, 'config-bad.json');
  /** Never created: demo B points SIDEQUEST_CODEX_BIN at it. */
  const missingCodex = join(work, 'missing-codex');
  const stateEnv: Record<string, string> = { [ENV_STATE_DIR]: stateDir };
  const report = buildStandInReport(E2E_REPORT_CHARS);

  out(`smoke:live e2e (${E2E_LEGS} legs, work dir ${work}, ask client timeout ${ASK_TIMEOUT_MS} ms)`);
  out(`server: ${process.execPath} ${DIST_INDEX}`);
  const baseline = await cliProcesses('baseline');
  if (baseline.length > 0) {
    out(`pre-existing CLI processes (ignored by the survivor check): ${baseline.length}`);
    for (const row of baseline) out(`  ~ ${row.line}`);
  }

  let jobId: string | undefined;
  try {
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(reportPath, report);
    writeFileSync(configCap, JSON.stringify({ outputCap: E2E_CAP }));
    writeFileSync(configBad, JSON.stringify({ outputCap: 'abc' }));

    await runLeg(1, 'preflight', 'preflight', async () => {
      if ((await preflight()) !== 0) fail('preflight', 'preflight exited 1 (see its FAIL lines above)');
    });

    await runLeg(2, 'list_providers', 'list_providers', async () => {
      await withServer(async (client) => {
        const call = await callTool(client, 'list_providers', {});
        out(`list_providers${call.isError ? ' (isError)' : ''} in ${call.elapsedMs} ms: ${call.text}`);
        if (!call.ok || call.payload === undefined) {
          fail('list_providers', `isError: ${call.text}`);
          return;
        }
        const rows = providerRows(call.payload);
        if (rows.size !== 5) fail('list_providers', `expected 5 provider rows, got ${rows.size}`);
        for (const id of PROVIDERS) {
          const row = rows.get(id);
          if (row === undefined) {
            fail('list_providers', `no ${id} row`);
            continue;
          }
          if (row.ok !== true) fail('list_providers', `${id} ok is ${JSON.stringify(row.ok)}: ${String(row.line)}`);
          if (typeof row.resolvedPath !== 'string') fail('list_providers', `${id} has no resolvedPath`);
        }
        for (const id of RESEARCH_PROVIDERS) {
          const row = rows.get(id);
          if (row === undefined) {
            fail('list_providers', `no ${id} row`);
            continue;
          }
          if (row.line !== 'ready (handoff)') fail('list_providers', `${id} line is ${JSON.stringify(row.line)}, expected "ready (handoff)"`);
        }
        for (const [id, row] of rows) {
          if (row.enabled !== true) fail('list_providers', `${id} enabled is ${JSON.stringify(row.enabled)}`);
        }
        out(`config: ${JSON.stringify(call.payload.config)}`);
      });
    });

    await runLeg(3, 'ask codex-cli and gemini-cli', 'ask', async () => {
      const agyPath = findOnPath('agy');
      await withServer(async (client) => {
        const codex = await askLeg(client, 'codex-cli', DEFAULT_PROMPT, agyPath);
        if (!codex.ok) fail('ask codex-cli', `not ok after ${codex.elapsedMs} ms (see the isError line above)`);
        else if (!codex.citesUrl) fail('ask codex-cli', 'the answer cites no URL');
        out('');
        const gemini = await askLeg(client, 'gemini-cli', DEFAULT_PROMPT, agyPath);
        if (!gemini.ok) fail('ask gemini-cli', `not ok after ${gemini.elapsedMs} ms (see the isError line above)`);
      });
    });

    await runLeg(4, `handoff loop (${ENV_STATE_DIR}=${stateDir})`, 'handoff', async () => {
      await withServer(async (client) => {
        const payload = await reportedCall(client, 'research_start', 'chatgpt-app', { provider: 'chatgpt-app', brief: DEFAULT_BRIEF });
        if (payload === undefined) return;
        showFields(payload, ['jobId', 'status', 'appUrl', 'meta']);
        if (payload.status !== 'awaiting-user') fail('handoff', `research_start status is ${JSON.stringify(payload.status)}, expected awaiting-user`);
        const id = payload.jobId;
        if (typeof id === 'string' && JOB_ID_PATTERN.test(id)) jobId = id;
        else fail('handoff', `research_start jobId ${JSON.stringify(id)} does not match j_<16 hex chars>`);
      }, stateEnv);
      if (jobId === undefined) {
        fail('handoff', 'research_start gave no job; the rest of the loop is skipped');
        return;
      }
      const id = jobId;

      await withServer(async (client) => {
        const payload = await reportedCall(client, 'research_status', id, { jobId: id });
        if (payload === undefined) {
          fail('handoff', 'research_status failed');
          return;
        }
        showFields(payload, ['status']);
        if (payload.status !== 'awaiting-user') fail('handoff', `research_status status is ${JSON.stringify(payload.status)}, expected awaiting-user`);
      }, stateEnv);

      await withServer(async (client) => {
        const payload = await reportedCall(client, 'research_import', `${id} (path ${reportPath})`, { jobId: id, path: reportPath });
        if (payload === undefined) {
          fail('handoff', 'research_import failed');
          return;
        }
        showFields(payload, ['status', 'source', 'reportChars', 'meta']);
        if (payload.status !== 'done') fail('handoff', `research_import status is ${JSON.stringify(payload.status)}, expected done`);
        if (payload.reportChars !== E2E_REPORT_CHARS) fail('handoff', `research_import reportChars is ${String(payload.reportChars)}, expected ${E2E_REPORT_CHARS}`);
        if (payload.source !== 'claude-code') fail('handoff', `research_import source is ${JSON.stringify(payload.source)}, expected claude-code`);
      }, stateEnv);

      const windows: string[] = [];
      for (let page = 0; page < 3; page += 1) {
        const offset = page * E2E_PAGE_CHARS;
        const expectedNext = page < 2 ? offset + E2E_PAGE_CHARS : null;
        await withServer(async (client) => {
          const payload = await reportedCall(client, 'research_result', `${id} (offset ${offset})`, { jobId: id, offset });
          if (payload === undefined) {
            fail('handoff', `research_result offset ${offset} failed`);
            return;
          }
          out(pagingLine(payload));
          if (payload.nextOffset !== expectedNext) fail('handoff', `research_result offset ${offset}: nextOffset is ${String(payload.nextOffset)}, expected ${String(expectedNext)}`);
          if (payload.totalChars !== E2E_REPORT_CHARS) fail('handoff', `research_result offset ${offset}: totalChars is ${String(payload.totalChars)}, expected ${E2E_REPORT_CHARS}`);
          if (typeof payload.text === 'string') windows.push(payload.text.split(TRUNCATION_NOTICE)[0]);
          else fail('handoff', `research_result offset ${offset}: no text (status ${String(payload.status)})`);
        }, stateEnv);
      }
      const joined = windows.join('');
      if (joined === report) out(`report round trip: the ${windows.length} windows concatenate to the ${report.length}-char report`);
      else fail('handoff', `the ${windows.length} result windows (${joined.length} chars) do not concatenate to the report (${report.length} chars)`);
    });

    await runLeg(5, `override A: config file outputCap ${E2E_CAP} (${ENV_CONFIG}=${configCap})`, 'override-file', async () => {
      if (jobId === undefined) {
        fail('override-file', 'no job from the handoff leg');
        return;
      }
      const id = jobId;
      await withServer(async (client) => {
        const payload = await reportedCall(client, 'research_result', `${id} (outputCap ${E2E_CAP})`, { jobId: id });
        if (payload === undefined) {
          fail('override-file', 'research_result failed');
          return;
        }
        out(pagingLine(payload));
        if (payload.truncated !== true) fail('override-file', `truncated is ${String(payload.truncated)}, expected true`);
        if (payload.nextOffset !== E2E_CAP) fail('override-file', `nextOffset is ${String(payload.nextOffset)}, expected ${E2E_CAP}`);
        if (payload.totalChars !== E2E_REPORT_CHARS) fail('override-file', `totalChars is ${String(payload.totalChars)}, expected ${E2E_REPORT_CHARS}`);
      }, { ...stateEnv, [ENV_CONFIG]: configCap });
    });

    await runLeg(6, `override B: env ${ENV_CODEX_BIN}=${missingCodex}`, 'override-env', async () => {
      await withServer(async (client) => {
        const payload = await reportedCall(client, 'list_providers', `(${ENV_CODEX_BIN} set)`, {});
        if (payload === undefined) {
          fail('override-env', 'list_providers failed');
          return;
        }
        const rows = providerRows(payload);
        const codex = rows.get('codex-cli');
        const gemini = rows.get('gemini-cli');
        if (codex === undefined) fail('override-env', 'no codex-cli row');
        else {
          out(`  codex-cli: ok ${String(codex.ok)}: ${String(codex.line)}`);
          const line = typeof codex.line === 'string' ? codex.line : '';
          if (codex.ok !== false) fail('override-env', `codex-cli ok is ${JSON.stringify(codex.ok)}, expected false`);
          if (!line.includes('configured codex path')) fail('override-env', 'the codex-cli line does not say "configured codex path"');
          if (!line.includes(ENV_CODEX_BIN)) fail('override-env', `the codex-cli line does not name ${ENV_CODEX_BIN}`);
        }
        if (gemini === undefined) fail('override-env', 'no gemini-cli row');
        else {
          out(`  gemini-cli: ok ${String(gemini.ok)}: ${String(gemini.line)}`);
          if (gemini.ok !== true) fail('override-env', `gemini-cli ok is ${JSON.stringify(gemini.ok)}, expected true (the override must not touch agy)`);
        }
      }, { [ENV_CODEX_BIN]: missingCodex });
    });

    await runLeg(7, `override C: invalid config file (${ENV_CONFIG}=${configBad})`, 'override-invalid', async () => {
      await withServer(async (client) => {
        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name).sort();
        out(`tools (${names.length}): ${names.join(', ')}`);
        if (names.length !== 6) fail('override-invalid', `expected 6 tools, got ${names.length}`);
        const call = await callTool(client, 'list_providers', {});
        out(`list_providers${call.isError ? ' (isError)' : ''} after ${call.elapsedMs} ms: ${call.text}`);
        if (!call.isError) {
          fail('override-invalid', 'list_providers did not fail with the invalid config file');
          return;
        }
        const payload = call.payload ?? {};
        const text = typeof payload.message === 'string' ? payload.message : '';
        if (payload.error !== 'ConfigError') fail('override-invalid', `error is ${JSON.stringify(payload.error)}, expected ConfigError`);
        if (!text.includes('outputCap')) fail('override-invalid', 'the message does not name outputCap');
        if (!text.includes(configBad)) fail('override-invalid', 'the message does not name the config file path');
      }, { [ENV_CONFIG]: configBad });
    });

    await runLeg(8, 'leftovers and survivors', 'leftovers', async () => {
      const left = leftovers();
      const line = leftoverLine(left);
      out(line);
      if (left.length > 0) fail('leftovers', line);
      const before = new Set(baseline.map((row) => row.pid));
      const survivors = (await cliProcesses('after')).filter((row) => !before.has(row.pid));
      if (survivors.length === 0) {
        out('survivors: none (no new codex/antigravity process after the run)');
      } else {
        fail('survivors', `${survivors.length} new codex/antigravity process(es) after the run`);
        for (const row of survivors) out(`  ! ${row.line}`);
      }
    });
  } catch (e) {
    fail('e2e', `unexpected error: ${message(e)}`);
  } finally {
    out('');
    out(`== e2e ${E2E_LEGS}/${E2E_LEGS} cleanup ==`);
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (e) {
      fail('cleanup', `rm ${work}: ${message(e)}`);
    }
    if (existsSync(work)) fail('cleanup', `${work} still exists`);
    else out(`cleanup: removed ${work}`);
  }

  out('');
  if (failures.length === 0) {
    out('e2e: PASS');
    return 0;
  }
  for (const failure of failures) out(`e2e: FAIL ${failure.leg}: ${failure.reason}`);
  out(`e2e: FAIL (${failures.length} failure(s))`);
  return 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'preflight' && rest.length === 0) return preflight();
  if (sub === 'e2e') {
    if (rest.length > 0) return usageError(`e2e takes no arguments, got ${JSON.stringify(rest)}`);
    return e2e();
  }
  if (sub === 'ask') {
    const selection = rest[0] ?? 'all';
    if (!isSelection(selection)) {
      err(`unknown provider selection ${JSON.stringify(selection)}`);
      usage();
      return 2;
    }
    const prompt = rest.slice(1).join(' ');
    return ask(selection, prompt.length > 0 ? prompt : DEFAULT_PROMPT);
  }
  if (sub === 'research') return research(rest);
  usage();
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    err(`smoke:live: ${message(e)}`);
    process.exitCode = 1;
  },
);
