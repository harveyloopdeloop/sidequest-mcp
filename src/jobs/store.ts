import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, JobNotFound } from '../errors.ts';
import type { JobStatus } from '../providers/types.ts';

/**
 * The on-disk research job store (R004, D012, D019). One directory per job
 * below `<stateDir>/jobs/`, holding `job.json` (the record) and, once a
 * report was imported, `report.md`. Every write is atomic (temp file in the
 * same directory, then rename) so a second process, the M005 native host, or
 * a crashed server never observes a partial file. Directories are 0700 and
 * files 0600. Job ids are validated against an anchored pattern before any
 * path is built, so a traversal string never reaches the filesystem. Nothing
 * is cached in memory: every call reads the disk.
 */

export const JOB_SCHEMA_VERSION = 1 as const;
export const JOB_ID_PATTERN = /^j_[0-9a-f]{16}$/;
export const JOB_FILE = 'job.json';
export const REPORT_FILE = 'report.md';

/** Only handoff jobs exist in M001 (D019); the field is stored so later modes can coexist. */
export type JobMode = 'handoff';
/** Who imported the report: the Claude Code side (`research_import`) or the M005 browser extension. */
export type JobSource = 'claude-code' | 'extension';

export interface JobRecord {
  schemaVersion: 1;
  id: string;
  provider: string;
  mode: JobMode;
  status: JobStatus;
  createdAt: string;
  finishedAt?: string;
  brief: string;
  prompt: string;
  appUrl: string;
  source?: JobSource;
  reportChars?: number;
}

/** The caller-supplied part of a new record; `createdAt` defaults to now. */
export type NewJobFields = Omit<JobRecord, 'schemaVersion' | 'id' | 'createdAt'> & { createdAt?: string };

export interface CreateJobOptions {
  /** Id generator, overridable so tests can force a collision. */
  newId?: () => string;
  /** How many ids to try before giving up (default 8). */
  maxAttempts?: number;
}

const DEFAULT_ID_ATTEMPTS = 8;
const ID_MESSAGE_LIMIT = 80;
const REQUIRED_STRING_FIELDS = ['provider', 'mode', 'status', 'createdAt', 'brief', 'prompt', 'appUrl'] as const;
const OPTIONAL_STRING_FIELDS = ['finishedAt', 'source'] as const;

export function newJobId(): string {
  return `j_${randomBytes(8).toString('hex')}`;
}

export function isJobId(id: string): boolean {
  return typeof id === 'string' && JOB_ID_PATTERN.test(id);
}

export function jobsRoot(stateDir: string): string {
  return join(stateDir, 'jobs');
}

/** The job's directory; throws `JobNotFound` for an invalid id before any path is joined. */
export function jobDir(stateDir: string, id: string): string {
  if (!isJobId(id)) {
    const shown = typeof id === 'string' && id.length > ID_MESSAGE_LIMIT ? id.slice(0, ID_MESSAGE_LIMIT) : String(id);
    throw new JobNotFound(
      `job "${shown}" not found (not a valid job id)`,
      'use the jobId returned by research_start (format j_ followed by 16 hex characters)',
    );
  }
  return join(jobsRoot(stateDir), id);
}

export function jobPath(stateDir: string, id: string): string {
  return join(jobDir(stateDir, id), JOB_FILE);
}

export function reportPath(stateDir: string, id: string): string {
  return join(jobDir(stateDir, id), REPORT_FILE);
}

/** The `code` of a Node errno exception, or a placeholder for anything else. */
function errnoCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

function isMissingPath(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function notWritable(stateDir: string, err: unknown): ConfigError {
  return new ConfigError(
    `state dir ${stateDir} is not writable (${errnoCode(err)})`,
    `make ${stateDir} a writable directory or set SIDEQUEST_STATE_DIR to one`,
  );
}

function notReadable(stateDir: string, err: unknown): ConfigError {
  return new ConfigError(
    `state dir ${stateDir} is not readable (${errnoCode(err)})`,
    `make ${stateDir} a readable directory or set SIDEQUEST_STATE_DIR to one`,
  );
}

function notFound(stateDir: string, id: string): JobNotFound {
  return new JobNotFound(
    `job ${id} not found`,
    `use the jobId returned by research_start; jobs live under ${jobsRoot(stateDir)}`,
  );
}

function unreadableRecord(id: string, dir: string, reason: string): JobNotFound {
  return new JobNotFound(
    `job ${id} has an unreadable record in ${dir}: ${reason}`,
    `remove or fix ${join(dir, JOB_FILE)}, or start a new job with research_start`,
  );
}

/**
 * The configured state dir, or the `ConfigError` that names how to set one.
 * Shared by the handoff provider and the research tool handlers, so the
 * message and fix are the same wherever a missing state dir is noticed.
 */
export function requireStateDir(stateDir: string | undefined): string {
  if (stateDir === undefined) {
    throw new ConfigError(
      'no state directory: HOME and XDG_STATE_HOME are unset',
      'set SIDEQUEST_STATE_DIR to an absolute writable directory (or start the server with HOME set)',
    );
  }
  return stateDir;
}

/**
 * Create `<stateDir>/jobs` (and every missing parent) with mode 0700. Any
 * failure (ENOTDIR below a regular file, EACCES, EROFS, EPERM, ...) is a
 * `ConfigError` naming the directory and `SIDEQUEST_STATE_DIR`.
 */
export function ensureJobsRoot(stateDir: string): string {
  const root = jobsRoot(stateDir);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw notWritable(stateDir, err);
  }
  return root;
}

let tmpCounter = 0;

/**
 * Write `data` to a sibling temp file (mode 0600) and rename it over
 * `finalPath`. Readers see either the old or the new content, never a
 * partial file. A failed rename removes the temp file and rethrows.
 */
function writeAtomic(finalPath: string, data: string): void {
  const tmp = `${finalPath}.tmp-${process.pid}-${tmpCounter++}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    renameSync(tmp, finalPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Atomic write of `file` inside an existing job directory, with the store's error mapping. */
function writeInJob(stateDir: string, id: string, file: string, data: string): void {
  const dir = jobDir(stateDir, id);
  try {
    writeAtomic(join(dir, file), data);
  } catch (err) {
    if (isMissingPath(err)) throw notFound(stateDir, id);
    throw notWritable(stateDir, err);
  }
}

function serialize(record: JobRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function buildRecord(id: string, fields: NewJobFields): JobRecord {
  const record: JobRecord = {
    schemaVersion: JOB_SCHEMA_VERSION,
    id,
    provider: fields.provider,
    mode: fields.mode,
    status: fields.status,
    createdAt: fields.createdAt ?? new Date().toISOString(),
    brief: fields.brief,
    prompt: fields.prompt,
    appUrl: fields.appUrl,
  };
  if (fields.finishedAt !== undefined) record.finishedAt = fields.finishedAt;
  if (fields.source !== undefined) record.source = fields.source;
  if (fields.reportChars !== undefined) record.reportChars = fields.reportChars;
  return record;
}

/**
 * Allocate a job directory (regenerating the id on EEXIST) and write its
 * record atomically. The directory is created non-recursively with mode 0700
 * so a collision is an EEXIST rather than a silent reuse.
 */
export function createJob(stateDir: string, fields: NewJobFields, options: CreateJobOptions = {}): JobRecord {
  const root = ensureJobsRoot(stateDir);
  const maxAttempts = options.maxAttempts ?? DEFAULT_ID_ATTEMPTS;
  const generate = options.newId ?? newJobId;

  let id: string | undefined;
  for (let attempt = 0; attempt < maxAttempts && id === undefined; attempt++) {
    const candidate = generate();
    try {
      mkdirSync(jobDir(stateDir, candidate), { mode: 0o700 });
      id = candidate;
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') throw notWritable(stateDir, err);
    }
  }
  if (id === undefined) {
    throw new ConfigError(
      `could not allocate a job id after ${maxAttempts} attempts`,
      `check ${root} for a runaway number of job directories`,
    );
  }

  const record = buildRecord(id, fields);
  writeInJob(stateDir, id, JOB_FILE, serialize(record));
  return record;
}

/** Validate a parsed `job.json`; returns the record or the reason it is unusable. */
function parseRecord(text: string, id: string): JobRecord | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'invalid JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not a JSON object';
  const rec = value as Record<string, unknown>;
  if (rec.schemaVersion !== JOB_SCHEMA_VERSION) {
    return `schemaVersion ${JSON.stringify(rec.schemaVersion)} is not ${JOB_SCHEMA_VERSION}`;
  }
  if (rec.id !== id) return `record id ${JSON.stringify(rec.id)} does not match the directory name`;
  for (const key of REQUIRED_STRING_FIELDS) {
    if (typeof rec[key] !== 'string') return `missing or non-string field "${key}"`;
  }
  for (const key of OPTIONAL_STRING_FIELDS) {
    if (rec[key] !== undefined && typeof rec[key] !== 'string') return `non-string field "${key}"`;
  }
  if (rec.reportChars !== undefined && typeof rec.reportChars !== 'number') return 'non-numeric field "reportChars"';
  return rec as unknown as JobRecord;
}

/**
 * Read and validate a job record. A missing directory or file is "not
 * found"; a file that is not a schema-1 record for this id is "unreadable
 * record" (both `JobNotFound`, with the fix naming the path to inspect).
 */
export function readJob(stateDir: string, id: string): JobRecord {
  const dir = jobDir(stateDir, id);
  let text: string;
  try {
    text = readFileSync(join(dir, JOB_FILE), 'utf8');
  } catch (err) {
    if (isMissingPath(err)) throw notFound(stateDir, id);
    if (errnoCode(err) === 'EISDIR') throw unreadableRecord(id, dir, `${JOB_FILE} is a directory`);
    throw notReadable(stateDir, err);
  }
  const parsed = parseRecord(text, id);
  if (typeof parsed === 'string') throw unreadableRecord(id, dir, parsed);
  return parsed;
}

/** Replace the job record atomically (the directory must already exist). */
export function writeJob(stateDir: string, record: JobRecord): void {
  writeInJob(stateDir, record.id, JOB_FILE, serialize(record));
}

/** Write (or replace) the job's report atomically. */
export function writeReport(stateDir: string, id: string, text: string): void {
  writeInJob(stateDir, id, REPORT_FILE, text);
}

/** Read the job's report; a job without one is `JobNotFound` naming the fix. */
export function readReport(stateDir: string, id: string): string {
  const dir = jobDir(stateDir, id);
  try {
    return readFileSync(join(dir, REPORT_FILE), 'utf8');
  } catch (err) {
    if (isMissingPath(err)) {
      throw new JobNotFound(
        `job ${id} has no report file in ${dir}`,
        'import the report again with research_import (replace: true if the job is done)',
      );
    }
    throw notReadable(stateDir, err);
  }
}

/**
 * Every readable job record, oldest first. A missing jobs root is an empty
 * list; directories that are not job ids, job directories without a usable
 * record, temp files and loose files are skipped.
 */
export function listJobs(stateDir: string): JobRecord[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(jobsRoot(stateDir), { withFileTypes: true });
  } catch (err) {
    if (isMissingPath(err)) return [];
    throw notReadable(stateDir, err);
  }

  const records: JobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isJobId(entry.name)) continue;
    try {
      records.push(readJob(stateDir, entry.name));
    } catch {
      // A stray, corrupt or unreadable job must not hide the others.
    }
  }
  records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return records;
}
