import type { ToolAnnotations as SdkToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { EFFORT_LEVELS, MODEL_NAME_PATTERN } from '../config.ts';

// The model-name pattern lives in config.ts (the config file validates
// defaultModel with it too); re-exported so existing importers keep working.
export { MODEL_NAME_PATTERN } from '../config.ts';

/** The six tools every client sees; S02 to S05 implement them without renaming. */
export const TOOL_NAMES = [
  'ask',
  'research_start',
  'research_status',
  'research_result',
  'research_import',
  'list_providers',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Non-empty list of provider ids, as `z.enum` requires. */
export type ProviderIdTuple = readonly [string, ...string[]];

/** The SDK's own annotation type (readOnlyHint, destructiveHint, idempotentHint, openWorldHint, title). */
export type ToolAnnotations = SdkToolAnnotations;

export interface ToolDefinition<S extends z.ZodObject> {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
}

const JOB_ID = z.string().min(1).max(200).describe('Job id returned by research_start.');

const OFFSET = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Character offset to continue a capped result from; use the nextOffset of the previous call.');

/**
 * `ask` is a strict object so that an argument it does not know, above all the
 * `offset` of releases up to 0.1.2, is refused before a CLI run starts. A plain
 * object would drop the key silently and run the whole question again (D069).
 */
function askUnknownKeys(issue: { code?: string; keys?: unknown }): string | undefined {
  if (issue.code !== 'unrecognized_keys' || !Array.isArray(issue.keys)) return undefined;
  const keys = issue.keys.map(String);
  const named = `ask does not take ${keys.join(', ')}; nothing was run.`;
  return keys.includes('offset') ? `${named} ask returns the whole answer in one result, so there is no next page to read.` : named;
}

/**
 * Build the six tool definitions for the given provider ids. Input schemas are
 * plain `z.object` trees with no `.refine`, `.superRefine` or `.transform`, so
 * the SDK's zod-to-JSON-Schema conversion stays predictable; cross-field rules
 * (such as research_import needing exactly one of text or path) live in the
 * handlers.
 */
export function buildToolDefinitions(providerIds: ProviderIdTuple) {
  const provider = z.enum(providerIds);

  return {
    ask: {
      name: 'ask',
      title: 'Ask a provider',
      description:
        'Ask a provider a one-shot, web-grounded question through its official CLI, using the ' +
        "user's own login (no API key). The call blocks until the CLI answers: a short question takes " +
        'about a minute, a broad one can take ten minutes or more. The *-app providers do not support ask; use research_start ' +
        'with them instead. The CLIs run headless with no shell and no approval channel, and the ' +
        'server prepends a fixed preamble saying so, so ask questions that web search can answer. ' +
        'The result holds the whole answer, however long; it is not stored, so calling again runs ' +
        'the question again and returns a different answer. A ProviderTemporaryError means the ' +
        "provider's service failed for a moment and the question is fine: wait, then make the same call " +
        'again. The server never retries by itself.',
      inputSchema: z.strictObject({
        provider: provider.describe('Provider id as listed by list_providers (a *-cli provider).'),
        prompt: z.string().min(1).max(32000).describe('The question to ask, self-contained.'),
        model: z
          .string()
          .min(1)
          .max(200)
          .regex(MODEL_NAME_PATTERN)
          .optional()
          .describe(
            "Model name passed through to the provider's CLI (letters, digits and . _ : / - only); omit for its default.",
          ),
        effort: z
          .enum(EFFORT_LEVELS)
          .optional()
          .describe('Reasoning effort hint; omit for the provider default.'),
      }, { error: askUnknownKeys }),
      annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
    },
    research_start: {
      name: 'research_start',
      title: 'Start a research job',
      description:
        'Start a research job with a provider. For *-app providers (the ChatGPT, Gemini and Claude ' +
        'apps) this returns a job in state awaiting-user together with the exact prompt to paste ' +
        'and the app URL: the user runs Deep Research in the app with their own subscription, ' +
        "copies the finished report with the app's own copy button, and research_import stores it " +
        'under the job id. CLI providers (*-cli) support ask only and reject research_start. Check ' +
        'progress with research_status and read the report with research_result.',
      inputSchema: z.object({
        provider: provider.describe('Provider id as listed by list_providers (a *-app provider).'),
        brief: z
          .string()
          .min(1)
          .max(32000)
          .describe('The research brief: question, scope, what a good report contains.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
    },
    research_status: {
      name: 'research_status',
      title: 'Check a research job',
      description:
        'Return the state of a research job by jobId: awaiting-user (the user still has to run ' +
        'Deep Research in the app and import the report with research_import) or done (report ' +
        'imported), plus the provider and timestamps. Use it to see whether research_result will ' +
        'return a report yet. An unknown jobId returns a JobNotFound error with the fix.',
      inputSchema: z.object({ jobId: JOB_ID }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    research_result: {
      name: 'research_result',
      title: 'Read a research report',
      description:
        'Return the imported report of a research job by jobId. For an awaiting-user job this ' +
        'returns the job status, the prompt to paste and the app URL instead of an error, so the ' +
        "handoff can be relayed again. The report is capped at the server's output cap; when the " +
        'result has a non-null nextOffset, call again with the same jobId and offset=nextOffset to ' +
        'read the rest.',
      inputSchema: z.object({ jobId: JOB_ID, offset: OFFSET }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    research_import: {
      name: 'research_import',
      title: 'Import a research report',
      description:
        'Store the report the user copied from the app under an existing research job. Exactly ' +
        'one of text (the report content) or path (a file the server reads) is required. A job ' +
        'that is already done is only overwritten when replace is true; otherwise the import is ' +
        'rejected. After a successful import the job is done and research_result returns the report.',
      inputSchema: z.object({
        jobId: JOB_ID,
        text: z.string().min(1).optional().describe('The report text as copied from the app.'),
        path: z
          .string()
          .min(1)
          .optional()
          .describe('Path to a file containing the report, read by the server instead of text.'),
        replace: z
          .boolean()
          .optional()
          .describe('Set true to overwrite the report of a job that is already done.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
    },
    list_providers: {
      name: 'list_providers',
      title: 'List providers',
      description:
        'List every provider with a one-line health status and, when it is not ready, the exact ' +
        'command to fix it: ready, ready (handoff) for the app providers, <bin> not found on PATH ' +
        'with the install and login commands, not logged in with the login command, or status ' +
        'check timed out. Also shows what each provider can do (ask, research by handoff) and the ' +
        'resolved binary path of a CLI provider. Never echoes CLI output or account details.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
  } satisfies { [K in ToolName]: ToolDefinition<z.ZodObject> & { name: K } };
}

export type ToolDefinitions = ReturnType<typeof buildToolDefinitions>;

export type AskArgs = z.infer<ToolDefinitions['ask']['inputSchema']>;
export type ResearchStartArgs = z.infer<ToolDefinitions['research_start']['inputSchema']>;
export type ResearchStatusArgs = z.infer<ToolDefinitions['research_status']['inputSchema']>;
export type ResearchResultArgs = z.infer<ToolDefinitions['research_result']['inputSchema']>;
export type ResearchImportArgs = z.infer<ToolDefinitions['research_import']['inputSchema']>;
export type ListProvidersArgs = z.infer<ToolDefinitions['list_providers']['inputSchema']>;

function listIds(ids: readonly string[]): string {
  return ids.length > 0 ? ids.join(', ') : 'none configured';
}

/**
 * Server `instructions` shown to the client on initialize. Names every tool
 * and every provider id so the model knows the handoff loop without a
 * tools/list round trip.
 */
export function buildInstructions(input: {
  askProviderIds: readonly string[];
  researchProviderIds: readonly string[];
}): string {
  return [
    "sidequest-mcp lets you consult other AI providers through the user's own subscriptions and CLI logins; it needs no API keys and never reads credentials.",
    `ask sends a one-shot, web-grounded question to a CLI provider (${listIds(input.askProviderIds)}); it may take many minutes and returns the whole answer in one result.`,
    `Research is by handoff to an app provider (${listIds(input.researchProviderIds)}): research_start returns the prompt to paste and the app URL, the user runs Deep Research in the app and copies the report, research_import stores it, research_status shows the job state and research_result returns the report.`,
    'list_providers shows the health of every provider and the exact command that fixes it; call it first when a provider is not ready.',
  ].join('\n');
}
