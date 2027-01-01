import type { ServerContext } from '@modelcontextprotocol/server';
import type { Config } from '../config.ts';
import { CapabilityNotSupported, SidequestError, type ToolResult } from '../errors.ts';
import { readJob, requireStateDir } from '../jobs/store.ts';
import { getProvider, requireEnabled } from '../providers/index.ts';
import type {
  ProviderContext,
  ProviderModule,
  ResearchCapability,
  ResearchImportRequest,
  ResearchJobView,
  ResearchResultView,
} from '../providers/types.ts';
import { cappedTextResult, okResult, withToolErrors } from './result.ts';
import type { ResearchImportArgs, ResearchResultArgs, ResearchStartArgs, ResearchStatusArgs } from './schemas.ts';

/**
 * The four `research_*` tools (S03; R002, R003, R004, R012, R024). They are
 * deliberately thin: every rule about a job lives in the provider's
 * `research` capability (src/providers/handoff.ts) and the store
 * (src/jobs/store.ts). What the handlers own is
 *
 * 1. the mapping from a client's `jobId` to the provider that started the
 *    job, read from the stored record, so a client can never route a job to
 *    another provider;
 * 2. the payload shape of each tool (`research_result` pages a finished
 *    report through `cappedTextResult`, everything else is one JSON object);
 * 3. one stderr line per failed call (`[sidequest-mcp] research_<tool> <id>:
 *    <ErrorCode>`), never the brief, the prompt or the report.
 *
 * Order of checks on every call: the config is loaded first (a `ConfigError`
 * wins before any disk access), then the store validates the job id (a
 * malformed or unknown id is `JobNotFound` before any provider code runs),
 * then the provider is resolved from the record and asked for `research`.
 * `research_start` has no job yet: after the config it resolves the provider
 * from the argument, gates it with `requireEnabled` (a provider disabled by
 * `enabledProviders` is `ProviderNotAvailable` before any disk access) and
 * then asks for `research`. The three job-id tools are deliberately not
 * gated: the stored record decides the provider, and a job started before
 * its provider was disabled must stay readable and importable.
 */

/** What `createServer` hands the handlers: the registry, a lazy config and the environment. */
export interface ResearchDeps {
  registry: readonly ProviderModule[];
  /** Called on every tool call, never at startup, so a bad env value is a tool error, not a crash. */
  config: () => Config;
  env: NodeJS.ProcessEnv;
}

export type ResearchHandler<Args> = (args: Args, ctx: ServerContext) => Promise<ToolResult>;

type ResearchTool = 'research_start' | 'research_status' | 'research_result' | 'research_import';

/** Longest id echoed in a log line. */
const LOG_ID_LIMIT = 80;

/** The provider's `research` capability, or the `CapabilityNotSupported` that points at `ask`. */
export function requireResearch(provider: ProviderModule): ResearchCapability {
  if (provider.research === undefined) {
    throw new CapabilityNotSupported(`${provider.id} supports ask only`, `call ask with provider ${provider.id}`);
  }
  return provider.research;
}

export interface JobProvider {
  provider: ProviderModule;
  research: ResearchCapability;
}

/**
 * The provider that owns `jobId`, taken from the stored record: the state
 * dir (`ConfigError` naming SIDEQUEST_STATE_DIR), the record (`JobNotFound`
 * for a malformed or unknown id, before any provider code), the registry
 * (`ProviderNotAvailable` when the stored provider is no longer registered),
 * then its research capability (`CapabilityNotSupported`).
 */
export function providerForJob(cfg: Config, jobId: string, registry: readonly ProviderModule[]): JobProvider {
  const stateDir = requireStateDir(cfg.stateDir);
  const record = readJob(stateDir, jobId);
  const provider = getProvider(record.provider, registry);
  return { provider, research: requireResearch(provider) };
}

/** The id as it appears in a log line: printable ASCII, one line, at most `LOG_ID_LIMIT` characters. */
function logId(id: string): string {
  const shown = id.length > LOG_ID_LIMIT ? id.slice(0, LOG_ID_LIMIT) : id;
  return shown.replace(/[^\x20-\x7e]/g, '?');
}

/**
 * Wrap a handler body: a thrown `SidequestError` is recorded on stderr as one
 * line naming the tool, the provider id or job id and the error code, then
 * rethrown into `withToolErrors`, which turns it into the `isError` result.
 * Anything else passes straight through (toToolError logs it in full).
 */
function logged<Args>(
  tool: ResearchTool,
  subject: (args: Args) => string,
  body: (args: Args, ctx: ServerContext) => Promise<ToolResult>,
): ResearchHandler<Args> {
  return withToolErrors(async (args: Args, ctx: ServerContext) => {
    try {
      return await body(args, ctx);
    } catch (err) {
      if (err instanceof SidequestError) {
        console.error(`[sidequest-mcp] ${tool} ${logId(subject(args))}: ${err.code}`);
      }
      throw err;
    }
  });
}

function providerContext(cfg: Config, deps: ResearchDeps, ctx: ServerContext): ProviderContext {
  return { config: cfg, env: deps.env, signal: ctx.mcpReq.signal };
}

/** The job fields of a status-like payload, in a fixed order; absent fields are left out (no nulls). */
function jobFields(view: ResearchJobView): Record<string, unknown> {
  const fields: Record<string, unknown> = { jobId: view.jobId, status: view.status, createdAt: view.createdAt };
  if (view.finishedAt !== undefined) fields.finishedAt = view.finishedAt;
  if (view.prompt !== undefined) fields.prompt = view.prompt;
  if (view.appUrl !== undefined) fields.appUrl = view.appUrl;
  if (view.source !== undefined) fields.source = view.source;
  if (view.reportChars !== undefined) fields.reportChars = view.reportChars;
  return fields;
}

/** The bookkeeping fields of a finished report (no prompt, no appUrl: the text is the payload). */
function reportFields(view: ResearchJobView): Record<string, unknown> {
  const fields: Record<string, unknown> = { jobId: view.jobId, status: view.status, createdAt: view.createdAt };
  if (view.finishedAt !== undefined) fields.finishedAt = view.finishedAt;
  if (view.source !== undefined) fields.source = view.source;
  if (view.reportChars !== undefined) fields.reportChars = view.reportChars;
  return fields;
}

/** `research_status` and the not-yet-done branch of `research_result`: status, prompt and URL, never `text`. */
function statusResult(providerId: string, view: ResearchJobView): ToolResult {
  return okResult({ ok: true, provider: providerId, ...jobFields(view) });
}

/**
 * `research_start`: the provider must be enabled (`requireEnabled`, before
 * the capability check so a disabled CLI provider is reported as disabled,
 * not as ask-only) and must have `research` (the CLI providers answer
 * `CapabilityNotSupported` pointing at `ask`); the result is the new
 * `awaiting-user` job with the wrapped prompt, the plain app URL and the
 * provider's `meta` (clipboard outcome, job directory).
 */
export function researchStartHandler(deps: ResearchDeps): ResearchHandler<ResearchStartArgs> {
  return logged(
    'research_start',
    (args) => args.provider,
    async (args, ctx) => {
      const cfg = deps.config();
      const provider = getProvider(args.provider, deps.registry);
      requireEnabled(cfg, provider);
      const research = requireResearch(provider);
      const view = await research.start({ brief: args.brief }, providerContext(cfg, deps, ctx));
      return okResult({
        ok: true,
        provider: provider.id,
        jobId: view.jobId,
        status: view.status,
        prompt: view.prompt,
        appUrl: view.appUrl,
        createdAt: view.createdAt,
        meta: view.meta ?? {},
      });
    },
  );
}

/** `research_status`: the stored job as the provider shows it; read-only. */
export function researchStatusHandler(deps: ResearchDeps): ResearchHandler<ResearchStatusArgs> {
  return logged(
    'research_status',
    (args) => args.jobId,
    async (args, ctx) => {
      const cfg = deps.config();
      const { provider, research } = providerForJob(cfg, args.jobId, deps.registry);
      const view = await research.status(args.jobId, providerContext(cfg, deps, ctx));
      return statusResult(provider.id, view);
    },
  );
}

/**
 * `research_result`: a `done` job's report paged through the output cap
 * (`truncated`, `totalChars`, `offset`, `nextOffset`); any other state
 * answers like `research_status` (status, prompt, URL) so the handoff can be
 * relayed again instead of failing.
 */
export function researchResultHandler(deps: ResearchDeps): ResearchHandler<ResearchResultArgs> {
  return logged(
    'research_result',
    (args) => args.jobId,
    async (args, ctx) => {
      const cfg = deps.config();
      const { provider, research } = providerForJob(cfg, args.jobId, deps.registry);
      const view: ResearchResultView = await research.result(args.jobId, providerContext(cfg, deps, ctx));
      if (view.status === 'done' && typeof view.text === 'string') {
        return cappedTextResult({
          provider: provider.id,
          text: view.text,
          cap: cfg.outputCap,
          offset: args.offset,
          meta: {},
          extra: reportFields(view),
        });
      }
      return statusResult(provider.id, view);
    },
  );
}

/** `research_import`: store the pasted text or the named file under the job; the result is the `done` job. */
export function researchImportHandler(deps: ResearchDeps): ResearchHandler<ResearchImportArgs> {
  return logged(
    'research_import',
    (args) => args.jobId,
    async (args, ctx) => {
      const cfg = deps.config();
      const { provider, research } = providerForJob(cfg, args.jobId, deps.registry);
      const req: ResearchImportRequest = { jobId: args.jobId };
      if (args.text !== undefined) req.text = args.text;
      if (args.path !== undefined) req.path = args.path;
      if (args.replace !== undefined) req.replace = args.replace;
      const view = await research.import(req, providerContext(cfg, deps, ctx));
      return okResult({ ok: true, provider: provider.id, ...reportFields(view), meta: view.meta ?? {} });
    },
  );
}
