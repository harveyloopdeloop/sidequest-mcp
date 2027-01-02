import { ENV_PREFIX, type Config } from '../config.ts';
import { ProviderNotAvailable, ProviderOutputError, ProviderTimeout, SidequestError } from '../errors.ts';
import { clipTail, redactEmails, runCommand, withTempCwd, type RunOutcome } from '../subprocess.ts';
import { withPreamble } from './ask-preamble.ts';
import { cliHealth, type CliSpec } from './cli-health.ts';
import type { AskRequest, AskResponse, ProviderContext } from './types.ts';

/**
 * The one `ask` implementation both CLI providers share (R001, R005, R006,
 * R009, R012). A provider module contributes a `CliAskDefinition` (its spec,
 * how to build the argv and how to read the answer); this module owns the
 * order of operations and the outcome-to-error mapping (S02 research 5.3):
 *
 * 1. Health gate: `cliHealth` (cached per binary) must say `ready`, otherwise
 *    `ProviderNotAvailable` names the install / login / status command and no
 *    process is started.
 * 2. One run in a private temp cwd (`withTempCwd`) through `runCommand`, with
 *    the caller's environment unchanged, the configured `askTimeoutMs` and the
 *    MCP request's abort signal. The prompt element is the server preamble
 *    (ask-preamble.ts) followed by the caller's text, so the model knows it
 *    is headless with no shell and no approval channel (D047). The directory
 *    is removed when the call ends, whatever happened.
 * 3. Every non-success outcome becomes a `SidequestError` whose `fix` names
 *    the action; stderr tails are already redacted by the runner and are
 *    clipped again here. Exit 0 hands the outcome to the provider's `parse`.
 *
 * `meta` never carries the prompt, the preamble, the raw envelope or stdout:
 * the command is reported with the whole prompt element replaced by `<prompt>`
 * and the temp directory by `<cwd>`. There is no retry anywhere: a second CLI run would
 * spend the user's quota again (R012). A failure the provider calls temporary is
 * reported as `ProviderTemporaryError`, so the caller can decide to ask again.
 */

/** Characters of (already redacted) stderr kept in an error message. */
export const ASK_TAIL_CHARS = 2000;
/** Stands in for the prompt in `meta.command`. */
export const PROMPT_PLACEHOLDER = '<prompt>';
/** Stands in for the temp working directory in `meta.command`. */
export const CWD_PLACEHOLDER = '<cwd>';
/** Prefix of the temp working directory created for every call. */
export const ASK_CWD_PREFIX = 'sidequest-ask-';

export type ExitOutcome = Extract<RunOutcome, { kind: 'exit' }>;

/** What a provider's `parse` extracts from a successful run. */
export interface ParsedAnswer {
  text: string;
  /** Provider-specific details merged into `meta` (never the prompt or raw output). */
  meta: Record<string, unknown>;
}

export interface CliAskDefinition {
  providerId: string;
  spec: CliSpec;
  /** Homebrew cask, for the `brew upgrade --cask` fix text. */
  cask: string;
  /** How the command is named in messages, e.g. `codex exec` or `agy -p`. */
  commandLabel: string;
  /** The exact argument list for one request; pure, may place files inside `cwd`. */
  buildArgv(req: AskRequest, ctx: { cwd: string; config: Config }): string[];
  /**
   * Turn an exit-0 outcome into the answer. Throw `ProviderOutputError` with
   * `genericFix` when the CLI's output is not what this version expects.
   */
  parse(outcome: ExitOutcome, cwd: string, genericFix: string): ParsedAnswer;
  /**
   * Explain a non-zero exit from what this CLI prints about its own failures.
   * `undefined` falls back to the exit code with the stderr tail.
   */
  explainFailure?(outcome: ExitOutcome): SidequestError | undefined;
}

/** The fix text for every "the CLI answered, but not in the expected shape" error. */
export function parseFix(def: Pick<CliAskDefinition, 'commandLabel' | 'cask'>): string {
  return (
    `run \`${def.commandLabel} ...\` yourself to see the raw output; ` +
    `upgrade with \`brew upgrade --cask ${def.cask}\` if the output format changed`
  );
}

function binEnvKey(spec: CliSpec): string {
  return `${ENV_PREFIX}${spec.configuredPathKey.toUpperCase()}_BIN`;
}

function statusCommand(spec: CliSpec): string {
  return `${spec.binName} ${spec.statusArgv.join(' ')}`;
}

/** Redact (again) and clip a stderr tail for an error message; `(none)` when empty. */
function tail(text: string): string {
  const clipped = clipTail(redactEmails(text), ASK_TAIL_CHARS);
  return clipped.length > 0 ? clipped : '(none)';
}

/**
 * The fix for a health line that is not `ready`. The lines are the constant
 * templates of `healthLine` (providers/cli-health.ts), so matching on their
 * prefix is stable and never depends on CLI output.
 */
function healthFix(spec: CliSpec, line: string): string {
  if (line.startsWith(`${spec.binName} not found on PATH`)) {
    return `install with \`${spec.installCommand}\`, then run \`${spec.loginCommand}\``;
  }
  if (line.startsWith('not logged in')) return `run \`${spec.loginCommand}\``;
  if (line.startsWith('configured ')) return `fix or unset ${binEnvKey(spec)}`;
  return `run \`${statusCommand(spec)}\` yourself, then call list_providers`;
}

/**
 * Map a run outcome to the exit-0 outcome or throw the error the user can act
 * on. Called inside the temp cwd, before the directory is removed.
 */
function expectExit(def: CliAskDefinition, outcome: RunOutcome, run: { path: string; timeoutMs: number }): ExitOutcome {
  const { spec, commandLabel } = def;
  switch (outcome.kind) {
    case 'timeout':
      throw new ProviderTimeout(
        `${commandLabel} did not finish within ${outcome.timeoutMs} ms; its process group was killed. stderr tail: ${tail(outcome.stderrTail)}`,
        `raise ${ENV_PREFIX}ASK_TIMEOUT_MS (currently ${run.timeoutMs}) or ask a smaller question`,
      );
    case 'aborted':
      throw new ProviderTimeout(
        `ask was cancelled by the client after ${outcome.durationMs} ms; process group killed`,
        'retry with a longer client timeout',
      );
    case 'spawn-error':
      throw new ProviderNotAvailable(
        `could not start ${run.path} (${outcome.code})`,
        `check that ${run.path} is executable, or set ${binEnvKey(spec)}`,
      );
    case 'output-overflow':
      throw new ProviderOutputError(
        `${commandLabel} printed more than ${outcome.capBytes} bytes; process group killed`,
        parseFix(def),
      );
    case 'exit': {
      if (outcome.code === 0) return outcome;
      const explained = def.explainFailure?.(outcome);
      if (explained !== undefined) throw explained;
      const how = outcome.code !== null ? `code ${outcome.code}` : `signal ${outcome.signal ?? 'unknown'}`;
      throw new ProviderOutputError(
        `${commandLabel} exited with ${how}. stderr tail: ${tail(outcome.stderrTail)}`,
        `run \`${statusCommand(spec)}\`, then try the command yourself`,
      );
    }
  }
}

async function runAsk(def: CliAskDefinition, req: AskRequest, ctx: ProviderContext): Promise<AskResponse> {
  const { spec } = def;

  // 1. Health gate: nothing is started unless the CLI is installed and logged in.
  const health = await cliHealth(spec, ctx);
  const path = health.resolvedPath;
  if (!health.ok || path === undefined) {
    throw new ProviderNotAvailable(`${def.providerId} is not available: ${health.line}`, healthFix(spec, health.line));
  }

  const timeoutMs = ctx.config.askTimeoutMs;
  // 2. One run in a private directory that disappears with the call.
  return withTempCwd(ASK_CWD_PREFIX, async (cwd) => {
    const argv = def.buildArgv({ ...req, prompt: withPreamble(req.prompt) }, { cwd, config: ctx.config });
    const outcome = await runCommand({
      path,
      argv,
      env: ctx.env,
      cwd,
      timeoutMs,
      signal: ctx.signal,
      label: spec.binName,
    });

    // 3. Map the outcome; parse runs while the cwd (and any answer file) still exists.
    const exit = expectExit(def, outcome, { path, timeoutMs });
    const parsed = def.parse(exit, cwd, parseFix(def));

    // The same argv with a placeholder prompt element: identical shape, no question text, no preamble.
    const masked = def
      .buildArgv({ ...req, prompt: PROMPT_PLACEHOLDER }, { cwd, config: ctx.config })
      .map((element) => element.split(cwd).join(CWD_PLACEHOLDER));
    const meta: Record<string, unknown> = {
      bin: path,
      command: `${spec.binName} ${masked.join(' ')}`,
      durationMs: exit.durationMs,
      exitCode: 0,
    };
    if (req.model !== undefined) meta.model = req.model;
    if (req.effort !== undefined) meta.effort = req.effort;
    Object.assign(meta, parsed.meta);

    return { text: parsed.text, meta };
  });
}

/**
 * `ask` for one CLI provider. Every expected failure is a `SidequestError`
 * (the tool layer turns it into an `isError` result); one stderr line per
 * failure names the provider and the error code so the server log explains a
 * failed call without echoing any CLI output.
 */
export async function cliAsk(def: CliAskDefinition, req: AskRequest, ctx: ProviderContext): Promise<AskResponse> {
  try {
    return await runAsk(def, req, ctx);
  } catch (err) {
    if (err instanceof SidequestError) console.error(`[sidequest-mcp] ask ${def.providerId}: ${err.code}`);
    throw err;
  }
}
