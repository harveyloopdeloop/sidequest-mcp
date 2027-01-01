import { copyToClipboard, describeClipboard } from '../clipboard.ts';
import { ImportRejected } from '../errors.ts';
import { validateImport } from '../jobs/import.ts';
import {
  createJob,
  jobDir,
  readJob,
  readReport,
  requireStateDir,
  writeJob,
  writeReport,
  type JobRecord,
} from '../jobs/store.ts';
import type {
  ProviderContext,
  ProviderModule,
  ResearchImportRequest,
  ResearchJobView,
  ResearchResultView,
  ResearchStartRequest,
} from './types.ts';

/**
 * The one `research` implementation the three app providers share (D013,
 * D015, D019, R024). Research is by handoff: `start` writes an
 * `awaiting-user` job (the wrapped prompt and the plain app URL) to the T01
 * store, then tries to put the prompt on the clipboard; the user runs Deep
 * Research in the app with their own subscription, copies the report with
 * the app's own button, and `import` stores it (`done`, `source:
 * claude-code`). `status` and `result` only read the store, so a second
 * server process sees the same job. No process is started except the
 * best-effort clipboard copy, which goes through the S02 runner and can never
 * fail a start.
 */

export interface HandoffApp {
  id: string;
  displayName: string;
  /** How the app is named in the prompt frame. */
  appName: string;
  /** The research feature's name in that app. */
  featureName: string;
  /** The plain URL the user opens; no deep link, no query parameters (D015). */
  appUrl: string;
}

export const HANDOFF_APPS: readonly HandoffApp[] = [
  {
    id: 'chatgpt-app',
    displayName: 'ChatGPT app (Deep Research by handoff)',
    appName: 'ChatGPT',
    featureName: 'Deep Research',
    appUrl: 'https://chatgpt.com/',
  },
  {
    id: 'gemini-app',
    displayName: 'Gemini app (Deep Research by handoff)',
    appName: 'Gemini',
    featureName: 'Deep Research',
    appUrl: 'https://gemini.google.com/app',
  },
  {
    id: 'claude-app',
    displayName: 'Claude app (Research by handoff)',
    appName: 'Claude',
    featureName: 'Research',
    appUrl: 'https://claude.ai/new',
  },
];

/** The app definition for a provider id; a typo is a programming error, so it throws at module load. */
export function handoffApp(id: string): HandoffApp {
  const app = HANDOFF_APPS.find((candidate) => candidate.id === id);
  if (!app) throw new Error(`no handoff app with id "${id}"`);
  return app;
}

/** Who imports through `research_import` (the M005 extension will use `extension`). */
export const HANDOFF_SOURCE = 'claude-code' as const;
export const HANDOFF_MODE = 'handoff' as const;

/**
 * The fixed prompt frame around the brief (D013). Pure. The brief is inserted
 * verbatim exactly once; nothing else in the prompt is model-controlled.
 */
export function wrapHandoffPrompt(app: Pick<HandoffApp, 'appName' | 'featureName'>, brief: string): string {
  return [
    `Use ${app.featureName} in ${app.appName} to research the brief below. Return the finished report as Markdown: ` +
      'a short summary first, then the findings with inline source URLs, then a final "Sources" section listing every URL used.',
    '',
    '## Brief',
    '',
    brief,
    '',
    'Write in English unless the brief asks for another language. Do not ask clarifying questions; state your assumptions in the report instead.',
  ].join('\n');
}

/** The job record as the tools show it; optional fields only when present so the JSON has no nulls. */
function toView(record: JobRecord): ResearchJobView {
  const view: ResearchJobView = {
    jobId: record.id,
    provider: record.provider,
    status: record.status,
    prompt: record.prompt,
    appUrl: record.appUrl,
    createdAt: record.createdAt,
  };
  if (record.finishedAt !== undefined) view.finishedAt = record.finishedAt;
  if (record.source !== undefined) view.source = record.source;
  if (record.reportChars !== undefined) view.reportChars = record.reportChars;
  return view;
}

/** The configured state dir, or the ConfigError that names how to set one (shared with the research tools). */
function stateDirOf(ctx: ProviderContext): string {
  return requireStateDir(ctx.config.stateDir);
}

async function start(app: HandoffApp, req: ResearchStartRequest, ctx: ProviderContext): Promise<ResearchJobView> {
  const stateDir = stateDirOf(ctx);
  const prompt = wrapHandoffPrompt(app, req.brief);
  // The record is on disk before the clipboard step, so a hung copy can never lose the job.
  const record = createJob(stateDir, {
    provider: app.id,
    mode: HANDOFF_MODE,
    status: 'awaiting-user',
    brief: req.brief,
    prompt,
    appUrl: app.appUrl,
  });
  const clip = await copyToClipboard(prompt, ctx);
  return { ...toView(record), meta: { clipboard: describeClipboard(clip), jobDir: jobDir(stateDir, record.id) } };
}

async function status(jobId: string, ctx: ProviderContext): Promise<ResearchJobView> {
  return toView(readJob(stateDirOf(ctx), jobId));
}

async function result(jobId: string, ctx: ProviderContext): Promise<ResearchResultView> {
  const stateDir = stateDirOf(ctx);
  const record = readJob(stateDir, jobId);
  const view: ResearchResultView = toView(record);
  if (record.status === 'done') view.text = readReport(stateDir, jobId);
  return view;
}

async function importReport(req: ResearchImportRequest, ctx: ProviderContext): Promise<ResearchJobView> {
  const stateDir = stateDirOf(ctx);
  const record = readJob(stateDir, req.jobId);
  if (record.status !== 'awaiting-user' && req.replace !== true) {
    throw new ImportRejected(
      `job ${record.id} is already ${record.status}`,
      'pass replace: true to overwrite its report, or start a new job with research_start',
    );
  }
  const payload = validateImport(
    { text: req.text, path: req.path },
    { env: ctx.env, importMaxBytes: ctx.config.importMaxBytes },
  );
  writeReport(stateDir, record.id, payload.text);
  const updated: JobRecord = {
    ...record,
    status: 'done',
    finishedAt: new Date().toISOString(),
    source: HANDOFF_SOURCE,
    reportChars: payload.text.length,
  };
  writeJob(stateDir, updated);
  return { ...toView(updated), meta: { importedFrom: payload.importedFrom, bytes: payload.bytes } };
}

/** A `ProviderModule` for one app: `auth: 'handoff'`, always-ready health, `research` and no `ask`. */
export function handoffProvider(app: HandoffApp): ProviderModule {
  return {
    id: app.id,
    displayName: app.displayName,
    auth: 'handoff',
    healthcheck: async () => ({ ok: true, line: 'ready (handoff)' }),
    research: {
      start: (req, ctx) => start(app, req, ctx),
      status,
      result,
      import: importReport,
    },
  };
}
