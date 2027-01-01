import type { AskRequest } from './types.ts';

/**
 * The exact `codex exec` argument list for `ask` (R011). Pure: no I/O and no
 * environment reads. `test/argv.test.ts` pins the arrays element by element
 * and `test/guards.test.ts` fails the build if a dangerous flag ever appears
 * anywhere under `src/`, comments included. Flags verified live on
 * 2026-12-24, re-checked against `codex exec --help` on 2026-12-25 (S02
 * research 4.1) and extended on 2026-12-28 (D047, see CODEX_ASK_FLAGS).
 *
 * Model-controlled input is the prompt text, always exactly one element and
 * always the last one, placed after `--` so codex can never read it as a
 * flag, plus the typed `model` / `effort` values the tool schema whitelists
 * (a model name cannot start with `-` or contain whitespace).
 */

/** Name of the answer file codex writes with `-o`; the caller puts it inside the temp cwd. */
export const CODEX_OUTPUT_FILE = 'last-message.md';

/** Homebrew cask that installs codex (for `brew upgrade --cask` fix text). */
export const CODEX_CASK = 'codex';

/**
 * Fixed flags between `exec` and `-o`: live web search, the read-only
 * sandbox, no session persisted, no git-repo requirement in the scratch cwd,
 * JSONL diagnostics on stdout (the answer itself comes from the `-o` file),
 * then the two shell tools removed from the model's tool set and the
 * approval policy set to never ask.
 *
 * The last three pairs exist because `codex exec` has no human to approve
 * anything: a shell command the sandbox refuses is retried with an
 * escalation request, which exec rejects at once, and the model can loop on
 * that until the runner's timeout (observed live on 2026-12-28). With the
 * shell tools disabled the model reports that shell access is unavailable
 * and answers from web search; `approval_policy` set to never asks silences
 * the "configured to ask a human for approval" warning. Every one of them
 * narrows what the CLI may do; none widens the sandbox.
 */
export const CODEX_ASK_FLAGS = [
  '--web-search',
  'live',
  '--sandbox',
  'read-only',
  '--ephemeral',
  '--skip-git-repo-check',
  '--json',
  '--disable',
  'shell_tool',
  '--disable',
  'unified_exec',
  '-c',
  'approval_policy="never"',
] as const;

export type CodexAskArgvInput = AskRequest & {
  /** Absolute path of the answer file (`-o`), normally `<tempCwd>/CODEX_OUTPUT_FILE`. */
  outputFile: string;
};

/**
 * codex treats the bare prompt `-` as "read the prompt from stdin"; the
 * runner ignores stdin, so codex would answer nothing. A trailing newline
 * keeps the text but makes it a different token. Every other prompt passes
 * through unchanged. The shared runner's preamble means a bare `-` no longer
 * reaches this module in practice; the guard stays so the module is safe on
 * its own.
 */
export function wrapCodexPrompt(prompt: string): string {
  return prompt.trim() === '-' ? `${prompt}\n` : prompt;
}

/**
 * `exec <CODEX_ASK_FLAGS> -o <outputFile> [--model <m>] [--effort <e>] -- <prompt>`.
 * The `--model` and `--effort` pairs are present only when given and sit
 * immediately before `--`; the prompt is always the last element.
 */
export function buildCodexAskArgv(input: CodexAskArgvInput): string[] {
  return [
    'exec',
    ...CODEX_ASK_FLAGS,
    '-o',
    input.outputFile,
    ...(input.model ? ['--model', input.model] : []),
    ...(input.effort ? ['--effort', input.effort] : []),
    '--',
    wrapCodexPrompt(input.prompt),
  ];
}
