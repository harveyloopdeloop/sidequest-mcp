import type { AskRequest } from './types.ts';

/**
 * The exact `agy` print-mode argument list for `ask` (R011). Pure: no I/O and
 * no environment reads. `test/argv.test.ts` pins the arrays element by element
 * and `test/guards.test.ts` fails the build if a dangerous flag ever appears
 * anywhere under `src/`, comments included. Flags verified live on 2026-12-24,
 * re-checked against `agy --help` on 2026-12-25 (S02 research 4.1) and
 * reduced on 2026-12-28 (D047, see AGY_PRINT_FLAGS).
 *
 * `-p` is a Go string flag: the element right after it is always its value,
 * so a prompt that starts with `-` can never be read as another flag. The
 * prompt is always exactly one element, at index 1, passed unchanged by this
 * module (the shared runner prepends the server preamble before calling it).
 *
 * The shared-server flag (`--no-server`) is deliberately absent: whether a
 * real print-mode turn leaves the shared server running is answered by the
 * S02 UAT (`agy server status` before and after); adding it is a one-line
 * change here plus a snapshot update.
 */

/** Homebrew cask that installs agy (for `brew upgrade --cask` fix text). */
export const AGY_CASK = 'antigravity-cli';

/** Output envelope flags: one JSON object on stdout instead of a transcript. */
export const AGY_ASK_FLAGS = ['--output-format', 'json'] as const;

/**
 * No slash-command expansion, so a prompt that starts with `/` is just text.
 *
 * Headless print mode already refuses every tool call that would need a
 * permission (observed live on 2026-12-25 and 2026-12-28: `denied_actions`
 * on an exit-0 turn), so no mode flag is needed to block edits or commands.
 * agy 1.6.4 itself warns that a mode flag has no effect while slash-command
 * expansion is disabled, which is why none is passed.
 */
export const AGY_PRINT_FLAGS = ['--disable-slash-commands'] as const;

/**
 * Seconds for `--print-timeout`: a few seconds below the runner's own
 * `askTimeoutMs`, so the CLI stops itself first and its envelope `status`
 * stays observable while the runner timer is the backstop. Never below 1
 * (`0s` would mean no CLI-side timeout at all). 1200000 ms gives 1195.
 */
export function printTimeoutSeconds(askTimeoutMs: number): number {
  return Math.max(1, Math.floor(askTimeoutMs / 1000) - 5);
}

export type AgyAskArgvInput = AskRequest & {
  /** Value for `--print-timeout`, from `printTimeoutSeconds(config.askTimeoutMs)`. */
  printTimeoutSeconds: number;
};

/**
 * `-p <prompt> <AGY_ASK_FLAGS> --print-timeout <n>s <AGY_PRINT_FLAGS> [--model <m>] [--effort <e>]`.
 * The `--model` and `--effort` pairs are appended in that order, only when given.
 */
export function buildAgyAskArgv(input: AgyAskArgvInput): string[] {
  return [
    '-p',
    input.prompt,
    ...AGY_ASK_FLAGS,
    '--print-timeout',
    `${input.printTimeoutSeconds}s`,
    ...AGY_PRINT_FLAGS,
    ...(input.model ? ['--model', input.model] : []),
    ...(input.effort ? ['--effort', input.effort] : []),
  ];
}
