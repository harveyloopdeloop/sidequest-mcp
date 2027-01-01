import { z } from 'zod';
import { PACKAGE_NAME, PACKAGE_VERSION, type Config } from '../config.ts';
import { ImportRejected, InvalidMessage, SidequestError, type ErrorCode } from '../errors.ts';
import { validateImport } from '../jobs/import.ts';
import {
  listJobs,
  readJob,
  requireStateDir,
  writeJob,
  writeReport,
  type JobRecord,
  type JobSource,
} from '../jobs/store.ts';

/**
 * The native messaging host's message set (D031): the request schema, the
 * reply shapes, the four handlers and the error mapping. No subprocess,
 * no stdout, no process state: everything comes in through `handleRequest`'s
 * context and goes out as a plain reply object the entry point frames. The
 * handlers reuse src/jobs/store.ts and src/jobs/import.ts unchanged, so the
 * extension gets exactly the rejections and fix texts Claude Code sees.
 */

/** Characters of the brief a `list` row carries; the popup card shows no more. */
export const BRIEF_PREVIEW_CHARS = 100;
/** Most rows a `list` reply carries (newest first); `truncated` says when more were waiting. */
export const MAX_LIST_ROWS = 200;
/** The `source` written on every report the host imports. */
export const HOST_SOURCE = 'extension' as const satisfies JobSource;

/** The four request types, in the order the fix text lists them. */
export const HOST_REQUEST_TYPES = ['list', 'prompt', 'import', 'status'] as const;
export type HostRequestType = (typeof HOST_REQUEST_TYPES)[number];

/** Every field of every request; an unknown field, a missing field or a wrong type is `InvalidMessage`. */
export const HOST_REQUEST_SCHEMA = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list') }),
  z.strictObject({ type: z.literal('prompt'), id: z.string() }),
  z.strictObject({ type: z.literal('import'), id: z.string(), text: z.string(), replace: z.boolean().optional() }),
  z.strictObject({ type: z.literal('status') }),
]);
export type HostRequest = z.infer<typeof HOST_REQUEST_SCHEMA>;

/** One compact `list` row: never the prompt, never the report. */
export interface HostJobRow {
  id: string;
  provider: string;
  appUrl: string;
  createdAt: string;
  briefPreview: string;
}

export interface ListReply {
  ok: true;
  jobs: HostJobRow[];
  truncated: boolean;
  stateDir: string;
}

export interface PromptReply {
  ok: true;
  id: string;
  provider: string;
  prompt: string;
  appUrl: string;
  createdAt: string;
}

export interface ImportReply {
  ok: true;
  id: string;
  provider: string;
  status: 'done';
  finishedAt: string;
  reportChars: number;
  source: typeof HOST_SOURCE;
  /** UTF-8 bytes of the stored text. */
  bytes: number;
}

export interface StatusReply {
  ok: true;
  name: string;
  version: string;
  stateDir: string | null;
  configFile: string | null;
}

/** The same vocabulary as the server's `ToolErrorPayload`, plus `InvalidMessage`. */
export interface HostErrorReply {
  ok: false;
  error: ErrorCode;
  message: string;
  fix: string;
}

export type HostOkReply = ListReply | PromptReply | ImportReply | StatusReply;
export type HostReply = HostOkReply | HostErrorReply;

export interface HostContext {
  env: NodeJS.ProcessEnv;
  config: Config;
}

const REQUEST_FIX =
  'send one of {"type":"list"}, {"type":"prompt","id"}, {"type":"import","id","text"[,"replace"]} or {"type":"status"}';
/** Same text as `toToolError` in src/errors.ts, so both binaries report an unexpected failure alike. */
const INTERNAL_FIX = 'unexpected server error; check the server stderr log and report it';

/** The request type of a parsed frame for the stderr line, or `unknown` when it names none of the four. */
export function requestTypeOf(value: unknown): HostRequestType | 'unknown' {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'unknown';
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && (HOST_REQUEST_TYPES as readonly string[]).includes(type)
    ? (type as HostRequestType)
    : 'unknown';
}

/**
 * Validate a parsed frame against the request schema. The first zod issue
 * becomes an `InvalidMessage` naming the field (or the unknown field) and the
 * fix lists the four accepted shapes.
 */
export function parseHostRequest(value: unknown): HostRequest {
  const parsed = HOST_REQUEST_SCHEMA.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (issue === undefined) throw new InvalidMessage('request is invalid', REQUEST_FIX);
  if (issue.code === 'unrecognized_keys') {
    throw new InvalidMessage(`request has unknown field "${issue.keys.join('", "')}"`, REQUEST_FIX);
  }
  const path = issue.path.map(String).join('.');
  const where = path.length > 0 ? `field "${path}"` : 'request';
  throw new InvalidMessage(`${where}: ${issue.message}`, REQUEST_FIX);
}

function toRow(record: JobRecord): HostJobRow {
  return {
    id: record.id,
    provider: record.provider,
    appUrl: record.appUrl,
    createdAt: record.createdAt,
    briefPreview: record.brief.slice(0, BRIEF_PREVIEW_CHARS),
  };
}

/** `awaiting-user` jobs, newest first (createdAt descending, then id), at most `MAX_LIST_ROWS` rows. */
function list(ctx: HostContext): ListReply {
  const stateDir = requireStateDir(ctx.config.stateDir);
  const waiting = listJobs(stateDir)
    .filter((record) => record.status === 'awaiting-user')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return {
    ok: true,
    jobs: waiting.slice(0, MAX_LIST_ROWS).map(toRow),
    truncated: waiting.length > MAX_LIST_ROWS,
    stateDir,
  };
}

/** The full wrapped prompt and the plain app URL of one job; the store rejects a malformed or unknown id. */
function prompt(id: string, ctx: HostContext): PromptReply {
  const record = readJob(requireStateDir(ctx.config.stateDir), id);
  return {
    ok: true,
    id: record.id,
    provider: record.provider,
    prompt: record.prompt,
    appUrl: record.appUrl,
    createdAt: record.createdAt,
  };
}

/**
 * Mirror of `importReport` in src/providers/handoff.ts: the same status
 * check, the same `validateImport`, report first and then the record, with
 * `source: 'extension'` instead of `claude-code`.
 */
function importText(id: string, text: string, replace: boolean | undefined, ctx: HostContext): ImportReply {
  const stateDir = requireStateDir(ctx.config.stateDir);
  const record = readJob(stateDir, id);
  if (record.status !== 'awaiting-user' && replace !== true) {
    throw new ImportRejected(
      `job ${record.id} is already ${record.status}`,
      'pass replace: true to overwrite its report, or start a new job with research_start',
    );
  }
  const payload = validateImport({ text }, { env: ctx.env, importMaxBytes: ctx.config.importMaxBytes });
  writeReport(stateDir, record.id, payload.text);
  const updated: JobRecord = {
    ...record,
    status: 'done',
    finishedAt: new Date().toISOString(),
    source: HOST_SOURCE,
    reportChars: payload.text.length,
  };
  writeJob(stateDir, updated);
  return {
    ok: true,
    id: updated.id,
    provider: updated.provider,
    status: 'done',
    finishedAt: updated.finishedAt as string,
    reportChars: payload.text.length,
    source: HOST_SOURCE,
    bytes: payload.bytes,
  };
}

/** Package name and version plus where the host looks; no store access, so it answers without a state dir. */
function status(ctx: HostContext): StatusReply {
  return {
    ok: true,
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    stateDir: ctx.config.stateDir ?? null,
    configFile: ctx.config.configFile.path ?? null,
  };
}

/** Serve one validated request; expected failures are thrown `SidequestError`s for `toHostError`. */
export function handleRequest(req: HostRequest, ctx: HostContext): HostOkReply {
  switch (req.type) {
    case 'list':
      return list(ctx);
    case 'prompt':
      return prompt(req.id, ctx);
    case 'import':
      return importText(req.id, req.text, req.replace, ctx);
    case 'status':
      return status(ctx);
  }
}

/**
 * The host's counterpart of `toToolError`: a `SidequestError` is reported
 * with its own code, message and fix; anything else becomes `InternalError`
 * with only its message in the reply and the full error (with stack) on
 * stderr, which Chrome shows in its native messaging log and never forwards.
 */
export function toHostError(err: unknown): HostErrorReply {
  if (err instanceof SidequestError) {
    return { ok: false, error: err.code, message: err.message, fix: err.fix };
  }
  console.error('[sidequest-mcp-host] internal error', err);
  return {
    ok: false,
    error: 'InternalError',
    message: err instanceof Error ? err.message : String(err),
    fix: INTERNAL_FIX,
  };
}
