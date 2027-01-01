import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/**
 * The one place the server runs a provider CLI for `ask` (R010, R011).
 *
 * Why this is not `runStatus` from providers/cli-health.ts: a status check
 * ignores all output and may kill only the direct child, but an `ask` run
 * must capture the answer, bound it, stop on a timeout or a client abort, and
 * leave no helper process behind. Three Node facts (probed on Node 26, S02
 * research 4.2) shape the design:
 *
 * - `spawn`'s `timeout` and `signal` options kill only the direct child; a
 *   helper the CLI started (`sh -c 'sleep 60 & sleep 60'`) survives. So the
 *   child is started `detached: true` (it becomes its own process-group
 *   leader) and every stop path sends SIGKILL to the whole group (`killGroup`).
 * - `close` waits for the stdio pipes, which a same-group grandchild can hold
 *   open long after the CLI itself exited. So the runner settles on `exit`
 *   plus a short drain grace for late output, then kills the group anyway.
 * - The runner owns its timer and its abort listener. It never passes
 *   `timeout` or `signal` to `spawn` and never calls `unref()`: the tool call
 *   awaits the child, so the event loop must stay alive for it.
 *
 * Security posture: argument arrays only (`shell: false`), stdin is `'ignore'`
 * unless the caller supplies text (the default is `stdio: ['ignore', 'pipe',
 * 'pipe']`), stdout is capped, stderr is kept as a short redacted tail, the
 * environment is passed through unchanged, and nothing here reads any file of
 * the CLIs (K002). POSIX only: negative-pid kills and detached process groups
 * do not exist on Windows.
 */

/** Default cap on captured stdout, in bytes. A CLI answer envelope is tens of KB. */
export const DEFAULT_STDOUT_CAP_BYTES = 4 * 1024 * 1024;
/** Default length of the stderr tail kept for error messages, in characters. */
export const DEFAULT_STDERR_TAIL_CHARS = 4000;
/** Default wait after `exit` for the stdio pipes to close before the group is killed and the run resolves. */
export const DEFAULT_DRAIN_GRACE_MS = 1000;

export interface RunOptions {
  /** Absolute path of the binary (resolved by the caller; never looked up through a shell). */
  path: string;
  /** Arguments, one array element each; the prompt is one element. */
  argv: readonly string[];
  /** Environment for the child, passed through unchanged. */
  env: NodeJS.ProcessEnv;
  /** Working directory for the child; `ask` uses a fresh directory from `withTempCwd`. */
  cwd: string;
  /** After this many ms the whole process group is killed and the outcome is `timeout`. */
  timeoutMs: number;
  /** Optional client abort (the MCP request signal); firing kills the group and yields `aborted`. */
  signal?: AbortSignal;
  /** Short name for the one stderr log line, e.g. the binary name. */
  label: string;
  /** Verb of the one stderr log line, default `ask` (the clipboard copy logs `clipboard`). */
  logVerb?: string;
  /** When set, stdin is a pipe that receives this text and is then closed; otherwise stdin is ignored. */
  stdinText?: string;
  /** Captured stdout above this many bytes kills the group and yields `output-overflow`. */
  stdoutCapBytes?: number;
  /** How many trailing characters of stderr are kept (redacted) in every outcome. */
  stderrTailChars?: number;
  /** How long to wait for `close` after `exit` (or after a kill) before resolving anyway. */
  drainGraceMs?: number;
}

export type RunOutcome =
  | {
      kind: 'exit';
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderrTail: string;
      durationMs: number;
    }
  | { kind: 'timeout'; timeoutMs: number; stderrTail: string; durationMs: number }
  | { kind: 'aborted'; stderrTail: string; durationMs: number }
  | { kind: 'spawn-error'; code: string }
  | { kind: 'output-overflow'; capBytes: number; stderrTail: string; durationMs: number };

/** Replace every email-like token (`something@something`) so an account name never leaves the server. */
export function redactEmails(text: string): string {
  return text.replace(/\S+@\S+/g, '<redacted>');
}

/** The last `max` characters of `text` (all of it when shorter; empty when `max` is not positive). */
export function clipTail(text: string, max: number): string {
  if (max <= 0) return '';
  return text.length <= max ? text : text.slice(text.length - max);
}

function errnoCode(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
}

/**
 * SIGKILL the process group led by `pid`, then `pid` itself as a fallback
 * (in case the child never became a group leader). ESRCH (already gone) and
 * EPERM are swallowed, so it is safe to call more than once. Non-positive
 * pids are refused: `kill(0)` would signal this server's own group.
 */
export function killGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ESRCH' && code !== 'EPERM') throw err;
    }
  }
}

/**
 * Run `fn` with a fresh private directory (`mkdtemp` under the OS temp dir,
 * mode 0o700) and remove it recursively afterwards, whether `fn` resolved,
 * rejected or was interrupted by a timeout. The CLI's cwd is this directory,
 * so whatever it writes there disappears with the call.
 */
export async function withTempCwd<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why a run is ending; the first reason recorded wins, later ones only kill. */
type Reason =
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'output-overflow' };

/**
 * Spawn `opts.path` with `opts.argv` and report how it ended. Never throws
 * for anything the child does: every failure is an outcome kind. The returned
 * promise resolves only after the group kill has been sent, so no helper
 * started by the CLI outlives the call. Exactly one line goes to stderr per
 * run (`[sidequest-mcp] <logVerb> <label>: <kind> in <ms> ms`, verb `ask` by
 * default); the prompt, stdout and stderr content are never logged.
 */
export function runCommand(opts: RunOptions): Promise<RunOutcome> {
  const stdoutCapBytes = opts.stdoutCapBytes ?? DEFAULT_STDOUT_CAP_BYTES;
  const stderrTailChars = opts.stderrTailChars ?? DEFAULT_STDERR_TAIL_CHARS;
  const drainGraceMs = opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    let reason: Reason | null = null;
    let overflowed = false;
    let child: ChildProcess | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrRing = '';
    const stderrDecoder = new StringDecoder('utf8');

    const elapsedMs = (): number => Math.round(performance.now() - startedAt);

    const settle = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      // Idempotent: kills whatever is left of the group in every exit path.
      if (child?.pid !== undefined) killGroup(child.pid);
      const ms = 'durationMs' in outcome ? outcome.durationMs : elapsedMs();
      console.error(`[sidequest-mcp] ${opts.logVerb ?? 'ask'} ${opts.label}: ${outcome.kind} in ${ms} ms`);
      resolve(outcome);
    };

    const buildOutcome = (): RunOutcome => {
      const stderrTail = clipTail(redactEmails(stderrRing + stderrDecoder.end()), stderrTailChars);
      const durationMs = elapsedMs();
      const why: Reason = reason ?? {
        kind: 'exit',
        code: child?.exitCode ?? null,
        signal: child?.signalCode ?? null,
      };
      switch (why.kind) {
        case 'timeout':
          return { kind: 'timeout', timeoutMs: opts.timeoutMs, stderrTail, durationMs };
        case 'aborted':
          return { kind: 'aborted', stderrTail, durationMs };
        case 'output-overflow':
          return { kind: 'output-overflow', capBytes: stdoutCapBytes, stderrTail, durationMs };
        case 'exit':
          return {
            kind: 'exit',
            code: why.code,
            signal: why.signal,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderrTail,
            durationMs,
          };
      }
    };

    /** Resolve when `close` arrives or after the drain grace, whichever is first. */
    const armDrain = (): void => {
      if (drainTimer !== undefined) return;
      drainTimer = setTimeout(() => settle(buildOutcome()), drainGraceMs);
    };

    const killFor = (why: Reason): void => {
      if (reason === null) reason = why;
      if (child?.pid !== undefined) killGroup(child.pid);
      armDrain();
    };

    const onAbort = (): void => killFor({ kind: 'aborted' });

    if (opts.signal?.aborted) {
      settle({ kind: 'aborted', stderrTail: '', durationMs: 0 });
      return;
    }

    const stdin: 'ignore' | 'pipe' = opts.stdinText === undefined ? 'ignore' : 'pipe';
    try {
      child = spawn(opts.path, [...opts.argv], {
        shell: false,
        detached: true,
        stdio: [stdin, 'pipe', 'pipe'],
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
      });
    } catch (err) {
      settle({ kind: 'spawn-error', code: errnoCode(err) });
      return;
    }

    child.on('error', (err) => {
      if (reason === null) settle({ kind: 'spawn-error', code: errnoCode(err) });
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflowed) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > stdoutCapBytes) {
        overflowed = true;
        stdoutChunks.length = 0;
        killFor({ kind: 'output-overflow' });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrRing = clipTail(stderrRing + stderrDecoder.write(chunk), stderrTailChars);
    });

    if (opts.stdinText !== undefined && child.stdin) {
      // EPIPE when the child exits before reading; the exit outcome is what matters.
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.stdinText);
    }

    child.on('exit', (code, signal) => {
      if (reason === null) reason = { kind: 'exit', code, signal };
      armDrain();
    });
    child.on('close', () => settle(buildOutcome()));

    timeoutTimer = setTimeout(() => killFor({ kind: 'timeout' }), opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
