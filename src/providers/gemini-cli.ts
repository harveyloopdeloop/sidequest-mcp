import { ProviderOutputError } from '../errors.ts';
import { redactEmails } from '../subprocess.ts';
import { AGY_CASK, buildAgyAskArgv, printTimeoutSeconds } from './agy-argv.ts';
import { cliAsk, type CliAskDefinition } from './cli-ask.ts';
import { cliHealth, type CliSpec } from './cli-health.ts';
import type { ProviderModule } from './types.ts';

export const AGY_SPEC: CliSpec = {
  binName: 'agy',
  statusArgv: ['login', '--status'],
  installCommand: 'brew install --cask antigravity-cli',
  loginCommand: 'agy login',
  configuredPathKey: 'agy',
};

/** How much of the CLI's output or error text an error message quotes (redacted). */
const QUOTE_CHARS = 300;
/** Longest `status` or denied-action `action` value copied into `meta` or a message. */
const WORD_CHARS = 40;
/** Most distinct denied-action kinds named in `meta` or a message. */
const MAX_DENIED_KINDS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lenient envelope parse: the JSON object between the first `{` and the last
 * `}` of stdout, so a stray banner line before or after it does not matter.
 * `undefined` when there is no parseable object.
 */
function parseEnvelope(stdout: string): Record<string, unknown> | undefined {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(stdout.slice(start, end + 1));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function quote(text: string): string {
  return redactEmails(text).slice(0, QUOTE_CHARS);
}

/** One short CLI vocabulary word (`status`, an `action` kind), redacted and clipped; never required to be a known value. */
function word(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? redactEmails(value).slice(0, WORD_CHARS) : undefined;
}

/**
 * The distinct `action` kinds of the envelope's `denied_actions`. Print mode
 * cannot answer a permission request, so every tool call the current mode does
 * not allow outright is refused and listed here (observed live on 2026-12-25:
 * `[{"action":"command",...}]` on an exit-0 `SUCCESS` turn with an empty
 * `response`). Only the kind is copied: the entries' display text is the
 * model's own and may echo the question.
 */
function deniedKinds(denied: unknown[]): string[] {
  const kinds = new Set<string>();
  for (const entry of denied) {
    kinds.add((isRecord(entry) ? word(entry.action) : undefined) ?? 'unknown');
    if (kinds.size >= MAX_DENIED_KINDS) break;
  }
  return [...kinds];
}

/**
 * `ask` through `agy -p` in print mode (argv in agy-argv.ts). The answer is
 * the `response` field of the JSON envelope on stdout; a non-empty `error`
 * field is reported as the CLI's own error. The envelope's bookkeeping
 * (conversation id, status, turns, seconds, token usage, denied actions) goes
 * into `meta`. The `status` vocabulary is never checked: the real CLI says
 * `SUCCESS` (recorded 2026-12-25), the research assumed `completed`, and a
 * future version may say something else again; the answer is the `response`.
 */
export const AGY_ASK: CliAskDefinition = {
  providerId: 'gemini-cli',
  spec: AGY_SPEC,
  cask: AGY_CASK,
  commandLabel: 'agy -p',
  buildArgv: (req, { config }) =>
    buildAgyAskArgv({ ...req, printTimeoutSeconds: printTimeoutSeconds(config.askTimeoutMs) }),
  parse: (outcome, _cwd, genericFix) => {
    const envelope = parseEnvelope(outcome.stdout);
    if (envelope === undefined) {
      throw new ProviderOutputError(
        `agy printed no JSON envelope (first ${QUOTE_CHARS} chars: ${quote(outcome.stdout)})`,
        genericFix,
      );
    }
    if (typeof envelope.error === 'string' && envelope.error.length > 0) {
      throw new ProviderOutputError(`agy reported an error: ${quote(envelope.error)}`, genericFix);
    }
    const status = word(envelope.status) ?? 'unknown';
    const denied = Array.isArray(envelope.denied_actions) ? envelope.denied_actions : undefined;
    const kinds = denied === undefined ? [] : deniedKinds(denied);
    const response = envelope.response;
    if (typeof response !== 'string' || response.length === 0) {
      if (denied !== undefined && denied.length > 0) {
        // The turn ended on a refused tool call instead of text: the user can act on the kind.
        throw new ProviderOutputError(
          `agy ended the turn (status ${status}) with an empty response after ${denied.length} tool action(s) were denied (${kinds.join(', ')}): ` +
            `print mode cannot grant permissions, so the model's tool call was refused and it wrote no answer. denied_actions head: ${quote(JSON.stringify(denied))}`,
          'ask a question the model can answer without running commands or editing files, or run `agy -p ...` yourself to see what it tried',
        );
      }
      throw new ProviderOutputError(
        `agy's JSON envelope (status ${status}) has no response (first ${QUOTE_CHARS} chars: ${quote(outcome.stdout)})`,
        genericFix,
      );
    }
    const meta: Record<string, unknown> = {};
    if (typeof envelope.conversation_id === 'string') meta.conversationId = envelope.conversation_id;
    if (typeof envelope.status === 'string') meta.status = status;
    if (typeof envelope.num_turns === 'number') meta.numTurns = envelope.num_turns;
    if (typeof envelope.duration_seconds === 'number') meta.durationSeconds = envelope.duration_seconds;
    if (isRecord(envelope.usage)) meta.usage = envelope.usage;
    if (denied !== undefined) {
      meta.deniedActions = denied.length;
      if (kinds.length > 0) meta.deniedActionKinds = kinds;
    }
    return { text: response, meta };
  },
};

/** Google's Antigravity CLI (`agy`), used with the user's Google AI subscription login. */
export const geminiCli: ProviderModule = {
  id: 'gemini-cli',
  displayName: 'Antigravity CLI (Google AI subscription)',
  auth: 'subscription-cli',
  ask: (req, ctx) => cliAsk(AGY_ASK, req, ctx),
  healthcheck: (ctx) => cliHealth(AGY_SPEC, ctx),
};
