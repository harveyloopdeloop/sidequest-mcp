import type { Config } from '../config.ts';

/** How a provider authenticates: the user's CLI login, a handoff to an app, or (not in M001) an API key. */
export type AuthKind = 'subscription-cli' | 'handoff' | 'api-key';

/** What a provider can do; S02 adds `ask` to the CLI modules, S03 adds `research` to the app modules. */
export type Capability = 'ask' | 'research';

/**
 * Lifecycle of a research job. Only `awaiting-user` and `done` are produced in
 * M001 (D019: research is by handoff to the apps); the other states are
 * reserved so later milestones do not rename the enum.
 */
export type JobStatus =
  | 'queued'
  | 'running'
  | 'awaiting-user'
  | 'done'
  | 'failed'
  | 'timeout'
  | 'cancelled';

/** One health line per provider; `resolvedPath` is set whenever a CLI binary was found. */
export interface Health {
  ok: boolean;
  line: string;
  resolvedPath?: string;
}

/** Everything a provider method may read: the loaded config, the environment to spawn with, and an optional abort signal. */
export interface ProviderContext {
  config: Config;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface AskRequest {
  prompt: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high';
}

export interface AskResponse {
  text: string;
  meta?: Record<string, unknown>;
}

export interface ResearchStartRequest {
  brief: string;
}

/** The job as shown by research_start / research_status. S03 may add fields (additive only). */
export interface ResearchJobView {
  jobId: string;
  provider: string;
  status: JobStatus;
  prompt?: string;
  appUrl?: string;
  source?: string;
  createdAt: string;
  finishedAt?: string;
  reportChars?: number;
  /** Provider details that are not part of the job record (e.g. the clipboard outcome, the import source). */
  meta?: Record<string, unknown>;
}

export interface ResearchResultView extends ResearchJobView {
  text?: string;
}

export interface ResearchImportRequest {
  jobId: string;
  text?: string;
  path?: string;
  replace?: boolean;
}

export interface ResearchCapability {
  start(req: ResearchStartRequest, ctx: ProviderContext): Promise<ResearchJobView>;
  status(jobId: string, ctx: ProviderContext): Promise<ResearchJobView>;
  result(jobId: string, ctx: ProviderContext): Promise<ResearchResultView>;
  import(req: ResearchImportRequest, ctx: ProviderContext): Promise<ResearchJobView>;
}

/**
 * The one interface every provider implements. Method names and their
 * optional-ness are fixed here: `ask` is present only on providers that can
 * answer a one-shot question, `research` only on providers that run (or hand
 * off) a research job, and `healthcheck` is always present.
 */
export interface ProviderModule {
  readonly id: string;
  readonly displayName: string;
  readonly auth: AuthKind;
  ask?(req: AskRequest, ctx: ProviderContext): Promise<AskResponse>;
  readonly research?: ResearchCapability;
  healthcheck(ctx: ProviderContext): Promise<Health>;
}

/** The capabilities a module actually implements, derived from its optional members. */
export function capabilitiesOf(p: ProviderModule): Capability[] {
  const caps: Capability[] = [];
  if (typeof p.ask === 'function') caps.push('ask');
  if (p.research) caps.push('research');
  return caps;
}
