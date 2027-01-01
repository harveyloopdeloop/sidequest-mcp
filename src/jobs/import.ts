import { readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { extname, isAbsolute, normalize, sep } from 'node:path';
import { ImportRejected } from '../errors.ts';

/**
 * Validation of a `research_import` payload (R004, R009, D026). The report
 * arrives either as pasted `text` or as the `path` of a file the user saved
 * from the app. The path is model-supplied, so it is read only after a fixed
 * sequence of checks: absolute (after `~` expansion), realpath, regular file,
 * no hidden segment, an allowed extension and a size under the configured cap
 * (checked on `stat`, before any read). Every rejection is an `ImportRejected`
 * whose message names the resolved path or the rule and whose fix names the
 * action. The text itself is never stripped or altered.
 */

export const IMPORT_EXTENSIONS = ['.md', '.markdown', '.txt'] as const;

export interface ImportPayload {
  text: string;
  importedFrom: 'text' | 'path';
  /** UTF-8 bytes of the text (file size for a path import). */
  bytes: number;
  /** The realpath of the file for a path import. */
  resolvedPath?: string;
}

export interface ImportRequest {
  text?: string;
  path?: string;
}

export interface ImportContext {
  env: NodeJS.ProcessEnv;
  importMaxBytes: number;
}

const CAP_ENV = 'SIDEQUEST_IMPORT_MAX_BYTES';
const PATH_FIX =
  'pass the absolute path of a .md or .txt file outside hidden directories (the server reads it as your user)';
const EXTENSION_LIST = '.md, .markdown or .txt';

function errnoCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

function overCap(what: string, max: number): ImportRejected {
  return new ImportRejected(`${what}, over the ${CAP_ENV} cap of ${max}`, `split the report or raise ${CAP_ENV}`);
}

function notReadable(path: string): ImportRejected {
  return new ImportRejected(`${path} is not readable by the server user`, PATH_FIX);
}

/**
 * Expand a leading `~` (or `~/...`) with `env.HOME` and require the result
 * to be absolute. Returns the normalised path; nothing is checked on disk.
 */
export function resolveImportPath(raw: string, env: NodeJS.ProcessEnv): string {
  let expanded = raw;
  if (raw === '~' || raw.startsWith('~/')) {
    const home = env.HOME;
    if (home === undefined || home.length === 0) {
      throw new ImportRejected(`path "${raw}" needs HOME to expand`, 'pass the absolute path instead');
    }
    expanded = `${home}${raw.slice(1)}`;
  }
  if (!isAbsolute(expanded)) throw new ImportRejected(`path "${raw}" is relative`, PATH_FIX);
  return normalize(expanded);
}

/** Map a realpath/stat failure on `path` to the rejection naming it. */
function resolveFailure(path: string, err: unknown): ImportRejected {
  const code = errnoCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') return new ImportRejected(`file ${path} not found`, PATH_FIX);
  if (code === 'EACCES' || code === 'EPERM') return notReadable(path);
  return new ImportRejected(`${path} cannot be read (${code})`, PATH_FIX);
}

function hasHiddenSegment(real: string): boolean {
  return real.split(sep).some((segment) => segment.startsWith('.'));
}

/** Resolve, check and read the file at `raw`; the size check runs on `stat`, before the read. */
function readImportFile(raw: string, ctx: ImportContext): ImportPayload {
  const resolved = resolveImportPath(raw, ctx.env);
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch (err) {
    throw resolveFailure(resolved, err);
  }
  let stat: Stats;
  try {
    stat = statSync(real);
  } catch (err) {
    throw resolveFailure(real, err);
  }
  if (!stat.isFile()) throw new ImportRejected(`${real} is not a regular file`, PATH_FIX);
  if (hasHiddenSegment(real)) throw new ImportRejected(`${real} is inside a hidden directory`, PATH_FIX);
  const extension = extname(real).toLowerCase();
  if (!(IMPORT_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new ImportRejected(`${real} does not end in ${EXTENSION_LIST}`, PATH_FIX);
  }
  if (stat.size > ctx.importMaxBytes) throw overCap(`file ${real} is ${stat.size} bytes`, ctx.importMaxBytes);
  let text: string;
  try {
    text = readFileSync(real, 'utf8');
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'EACCES' || code === 'EPERM') throw notReadable(real);
    throw new ImportRejected(`${real} cannot be read (${code})`, PATH_FIX);
  }
  return { text, importedFrom: 'path', bytes: stat.size, resolvedPath: real };
}

/**
 * Validate an import request and return the report text with its origin.
 * Order: exactly one of `text` / `path`; for `path` the file checks above;
 * for `text` the byte cap; finally the text must not be blank.
 */
export function validateImport(req: ImportRequest, ctx: ImportContext): ImportPayload {
  const hasText = req.text !== undefined;
  const hasPath = req.path !== undefined;
  if (hasText === hasPath) {
    throw new ImportRejected(
      'pass exactly one of text or path',
      'pass text (the pasted report) or path (a .md or .txt file), not both and not neither',
    );
  }

  let payload: ImportPayload;
  if (req.path !== undefined) {
    payload = readImportFile(req.path, ctx);
  } else {
    const text = req.text ?? '';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > ctx.importMaxBytes) throw overCap(`report text is ${bytes} bytes`, ctx.importMaxBytes);
    payload = { text, importedFrom: 'text', bytes };
  }

  if (payload.text.trim().length === 0) {
    throw new ImportRejected(
      'report text is empty',
      "copy the report with the app's copy button and paste it as text, or pass the path of the saved file",
    );
  }
  return payload;
}
