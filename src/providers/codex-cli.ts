import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProviderOutputError } from '../errors.ts';
import { cliAsk, type CliAskDefinition } from './cli-ask.ts';
import { cliHealth, type CliSpec } from './cli-health.ts';
import { buildCodexAskArgv, CODEX_CASK, CODEX_OUTPUT_FILE } from './codex-argv.ts';
import type { ProviderModule } from './types.ts';

export const CODEX_SPEC: CliSpec = {
  binName: 'codex',
  statusArgv: ['login', 'status'],
  installCommand: 'brew install --cask codex',
  loginCommand: 'codex login',
  configuredPathKey: 'codex',
};

/** The answer file's content, or '' when it is missing or unreadable. */
function readAnswerFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * `ask` through `codex exec` (argv in codex-argv.ts). The answer is the file
 * codex writes with `-o` inside the temp cwd; the JSONL diagnostics on stdout
 * are never parsed, so a change in that stream cannot break the answer.
 */
export const CODEX_ASK: CliAskDefinition = {
  providerId: 'codex-cli',
  spec: CODEX_SPEC,
  cask: CODEX_CASK,
  commandLabel: 'codex exec',
  buildArgv: (req, { cwd }) => buildCodexAskArgv({ ...req, outputFile: join(cwd, CODEX_OUTPUT_FILE) }),
  parse: (_outcome, cwd, genericFix) => {
    const text = readAnswerFile(join(cwd, CODEX_OUTPUT_FILE));
    if (text.trim().length === 0) throw new ProviderOutputError('codex produced no answer file', genericFix);
    return { text, meta: {} };
  },
};

/** OpenAI Codex CLI, used with the user's ChatGPT subscription login. */
export const codexCli: ProviderModule = {
  id: 'codex-cli',
  displayName: 'Codex CLI (ChatGPT subscription)',
  auth: 'subscription-cli',
  ask: (req, ctx) => cliAsk(CODEX_ASK, req, ctx),
  healthcheck: (ctx) => cliHealth(CODEX_SPEC, ctx),
};
