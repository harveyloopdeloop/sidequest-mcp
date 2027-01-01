import { accessSync, constants, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ProviderContext } from './providers/types.ts';
import { runCommand, type RunOutcome } from './subprocess.ts';

/**
 * Best-effort copy of the wrapped research prompt to the macOS clipboard
 * (S03, D023, R011). `research_start` calls this after the job record is on
 * disk, so nothing here can lose a job: the outcome is reported in the tool
 * result's `meta.clipboard` and never thrown. The copy goes through the S02
 * runner (`runCommand`), the only `ask`-grade process start the server has:
 * argument array, no shell, detached process group that is killed on timeout,
 * bounded stdin, redacted stderr that is never surfaced. This module starts no
 * process of its own, so the source guard "only cli-health.ts and
 * subprocess.ts start processes" still holds.
 *
 * `pbcopy` is looked up on the context's PATH only (no fixed `/usr/bin` path):
 * a PATH without it means "skipped", which is also how the tests keep the
 * developer's real clipboard untouched (test/helpers/client.ts
 * `NO_CLIPBOARD_PATH`).
 */

/** How long the clipboard tool may run before its process group is killed. */
export const CLIPBOARD_TIMEOUT_MS = 3000;
/** Wait for the stdio pipes to close after exit (or a kill) before the copy resolves. */
export const CLIPBOARD_DRAIN_MS = 200;
/** The clipboard tool's name on PATH. */
export const CLIPBOARD_BIN = 'pbcopy';

export type ClipboardOutcome =
  | { kind: 'copied' }
  | { kind: 'disabled' }
  | { kind: 'skipped' }
  | { kind: 'failed'; reason: string };

/** One short phrase for `meta.clipboard`; never contains the copied text or any stderr. */
export function describeClipboard(outcome: ClipboardOutcome): string {
  switch (outcome.kind) {
    case 'copied':
      return 'copied';
    case 'disabled':
      return 'disabled (SIDEQUEST_CLIPBOARD=0)';
    case 'skipped':
      return `skipped (no ${CLIPBOARD_BIN} on PATH)`;
    case 'failed':
      return `failed (${outcome.reason})`;
  }
}

/**
 * First executable regular file named `name` on `pathValue`, walked entry by
 * entry (empty entries skipped). Mirrors the lookup in scripts/smoke-live.ts;
 * nothing is cached.
 */
export function findOnPath(name: string, pathValue: string | undefined): string | undefined {
  const dirs = (pathValue ?? '').split(delimiter).filter((dir) => dir.length > 0);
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

/** The `failed` reason for every runner outcome that is not an exit 0. */
function failureReason(outcome: RunOutcome): string {
  switch (outcome.kind) {
    case 'timeout':
      return 'timeout';
    case 'aborted':
      return 'aborted';
    case 'spawn-error':
      return `spawn-error ${outcome.code}`;
    case 'output-overflow':
      return 'output-overflow';
    case 'exit':
      return outcome.code !== null ? `exit ${outcome.code}` : `signal ${outcome.signal ?? 'unknown'}`;
  }
}

/**
 * Copy `text` to the clipboard through `pbcopy` on the context's PATH.
 * `disabled` when `config.clipboard` is false (nothing started), `skipped`
 * when no `pbcopy` is on PATH, `copied` on exit 0, otherwise `failed` with a
 * short reason. Never throws and never logs itself: the runner's one stderr
 * line (`[sidequest-mcp] clipboard pbcopy: <kind> in <ms> ms`) is the record.
 */
export async function copyToClipboard(text: string, ctx: ProviderContext): Promise<ClipboardOutcome> {
  try {
    if (!ctx.config.clipboard) return { kind: 'disabled' };
    const path = findOnPath(CLIPBOARD_BIN, ctx.env.PATH);
    if (path === undefined) return { kind: 'skipped' };
    const outcome = await runCommand({
      path,
      argv: [],
      env: ctx.env,
      cwd: tmpdir(),
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      drainGraceMs: CLIPBOARD_DRAIN_MS,
      signal: ctx.signal,
      label: CLIPBOARD_BIN,
      logVerb: 'clipboard',
      stdinText: text,
    });
    if (outcome.kind === 'exit' && outcome.code === 0) return { kind: 'copied' };
    return { kind: 'failed', reason: failureReason(outcome) };
  } catch (err) {
    return { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }
}
