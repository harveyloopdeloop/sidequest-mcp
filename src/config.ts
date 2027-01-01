/**
 * Runtime configuration of sidequest-mcp (D027, D028).
 *
 * Three layers, merged key by key: `DEFAULT_CONFIG` < the optional JSON
 * config file < `SIDEQUEST_*` environment overrides. The file is found as
 * `SIDEQUEST_CONFIG` (an absolute path) > `$XDG_CONFIG_HOME/sidequest-mcp/config.json`
 * (when `XDG_CONFIG_HOME` is absolute) > `$HOME/.config/sidequest-mcp/config.json`.
 * A missing file at the default path is silent; a missing or unreadable file
 * at an explicit `SIDEQUEST_CONFIG` is a `ConfigError`. The config is read at
 * the first tool call and cached for the process; restart the Claude Code
 * session after editing the file. Every bad value, in the file or in the
 * environment, is a `ConfigError` whose message names the key (and the file
 * path for file values) and whose fix says what to change.
 *
 * | File key | Type / rule | Env override | Default |
 * | --- | --- | --- | --- |
 * | `outputCap` | positive integer, characters per `research_result` page | `SIDEQUEST_OUTPUT_CAP` | `20000` |
 * | `binDirs` | array of absolute directories searched after PATH | `SIDEQUEST_BIN_DIRS` (colon-separated; `''` = PATH only) | `/opt/homebrew/bin`, `/usr/local/bin` |
 * | `binPaths.codex` | absolute path of the codex binary | `SIDEQUEST_CODEX_BIN` | unset (PATH / binDirs lookup) |
 * | `binPaths.agy` | absolute path of the agy binary | `SIDEQUEST_AGY_BIN` | unset (PATH / binDirs lookup) |
 * | `healthTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_HEALTH_TIMEOUT_MS` | `5000` |
 * | `askTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_ASK_TIMEOUT_MS` | `1200000` |
 * | `stateDir` | absolute directory of the job store | `SIDEQUEST_STATE_DIR` (then `XDG_STATE_HOME`, `HOME`) | `~/.local/state/sidequest-mcp` |
 * | `clipboard` | boolean | `SIDEQUEST_CLIPBOARD` (`1/true/on/yes`, `0/false/off/no`) | `true` |
 * | `importMaxBytes` | positive integer, bytes | `SIDEQUEST_IMPORT_MAX_BYTES` | `2097152` |
 * | `enabledProviders` | non-empty array of provider ids | `SIDEQUEST_ENABLED_PROVIDERS` (comma-separated) | all providers |
 * | `providers.<id>.defaultModel` | model name: letters, digits and `. _ : / -`, not starting with `-` | `SIDEQUEST_<ID>_MODEL` | unset (the CLI's default) |
 * | `providers.<id>.defaultEffort` | `low`, `medium` or `high` | `SIDEQUEST_<ID>_EFFORT` | unset (the CLI's default) |
 *
 * `<ID>` is the provider id upper-snake-cased: `codex-cli` reads
 * `SIDEQUEST_CODEX_CLI_MODEL` and `SIDEQUEST_CODEX_CLI_EFFORT`. Precedence,
 * for every key: an env override beats the file, the file beats the default;
 * for `stateDir`: `SIDEQUEST_STATE_DIR` > file `stateDir` > `XDG_STATE_HOME`
 * > `HOME`. `healthCacheMs` is internal: no file key, no env override. The
 * file location itself is `SIDEQUEST_CONFIG` > `XDG_CONFIG_HOME` > `HOME`.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { ConfigError } from './errors.ts';

/** Prefix of every environment override the server reads. */
export const ENV_PREFIX = 'SIDEQUEST_';

// `../package.json` resolves to the repo root both from `src/` (type-stripped
// tests) and from `dist/` (built server); read once at module load.
const pkg = createRequire(import.meta.url)('../package.json') as { name: string; version: string };
export const PACKAGE_NAME: string = pkg.name;
export const PACKAGE_VERSION: string = pkg.version;

/** Directory name of the job store below `XDG_STATE_HOME` (or `~/.local/state`). */
export const STATE_DIR_NAME: string = PACKAGE_NAME;
/** Directory name of the config file below `XDG_CONFIG_HOME` (or `~/.config`); the same name as the state dir. */
export const CONFIG_DIR_NAME: string = STATE_DIR_NAME;
/** File name of the config file inside `CONFIG_DIR_NAME`. */
export const CONFIG_FILE_NAME = 'config.json';

/**
 * Model names a CLI accepts (R011): letters, digits and `. _ : / -` only,
 * never starting with `-` (so the value can never be read as a flag) and
 * never containing whitespace. Shared by the `ask` schema (through
 * src/tools/schemas.ts) and the config file, which bypasses that schema.
 */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/** Reasoning effort levels `ask` and the per-provider defaults accept. */
export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

/** Per-provider defaults the `ask` handler applies when the call omits `model` / `effort`. */
export interface ProviderDefaults {
  defaultModel?: string;
  defaultEffort?: Effort;
}

/**
 * Runtime configuration, built once by `loadConfig` from `DEFAULT_CONFIG`,
 * the optional config file and the `SIDEQUEST_*` environment overrides (see
 * the module comment for the key table). Timeouts are milliseconds:
 * `healthTimeoutMs` bounds a status check, `askTimeoutMs` bounds one `ask`
 * CLI run (the runner kills the whole process group when it elapses) and also
 * sets agy's `--print-timeout` a few seconds lower.
 */
export interface Config {
  /** Max characters of a stored report returned per `research_result` call (see capOutput); `ask` is never capped. */
  outputCap: number;
  /** Directories searched for `codex` / `agy` after PATH; empty = PATH only. */
  binDirs: readonly string[];
  /** Explicit binary paths that bypass the PATH / binDirs lookup. */
  binPaths: { codex?: string; agy?: string };
  /** How long a CLI status check may run before it is reported as timed out. */
  healthTimeoutMs: number;
  /** How long a provider health result is reused before re-checking. */
  healthCacheMs: number;
  /** How long one `ask` CLI run may take before its process group is killed (default 20 minutes). */
  askTimeoutMs: number;
  /**
   * Absolute directory that holds `jobs/` (the research job store), or
   * undefined when neither `SIDEQUEST_STATE_DIR`, a file `stateDir`, an
   * absolute `XDG_STATE_HOME` nor an absolute `HOME` is set. Nothing is
   * created until the first `research_start`; `ask` never needs it.
   */
  stateDir: string | undefined;
  /** Whether `research_start` tries to copy the wrapped prompt to the clipboard. */
  clipboard: boolean;
  /** Largest report (bytes of text or file size) `research_import` accepts. */
  importMaxBytes: number;
  /** Provider ids that may be used; undefined = every registered provider is enabled. */
  enabledProviders: readonly string[] | undefined;
  /** Per-provider `defaultModel` / `defaultEffort`, keyed by provider id; absent = no defaults. */
  providers: Readonly<Record<string, ProviderDefaults>>;
  /** Where the config file was looked for (undefined = no HOME, XDG or SIDEQUEST_CONFIG) and whether one was read. */
  configFile: { path: string | undefined; loaded: boolean };
}

export const DEFAULT_CONFIG: Config = {
  outputCap: 20000,
  binDirs: ['/opt/homebrew/bin', '/usr/local/bin'],
  binPaths: {},
  healthTimeoutMs: 5000,
  healthCacheMs: 5000,
  askTimeoutMs: 1200000,
  stateDir: undefined,
  clipboard: true,
  importMaxBytes: 2 * 1024 * 1024,
  enabledProviders: undefined,
  providers: {},
  configFile: { path: undefined, loaded: false },
};

const ENV_BIN_DIRS = `${ENV_PREFIX}BIN_DIRS`;
const ENV_CODEX_BIN = `${ENV_PREFIX}CODEX_BIN`;
const ENV_AGY_BIN = `${ENV_PREFIX}AGY_BIN`;
const ENV_OUTPUT_CAP = `${ENV_PREFIX}OUTPUT_CAP`;
const ENV_HEALTH_TIMEOUT_MS = `${ENV_PREFIX}HEALTH_TIMEOUT_MS`;
const ENV_ASK_TIMEOUT_MS = `${ENV_PREFIX}ASK_TIMEOUT_MS`;
const ENV_STATE_DIR = `${ENV_PREFIX}STATE_DIR`;
const ENV_CLIPBOARD = `${ENV_PREFIX}CLIPBOARD`;
const ENV_IMPORT_MAX_BYTES = `${ENV_PREFIX}IMPORT_MAX_BYTES`;
/** Absolute path of the config file; '' means unset. */
export const ENV_CONFIG = `${ENV_PREFIX}CONFIG`;
/** Comma-separated provider ids that beat the file's `enabledProviders`. */
export const ENV_ENABLED_PROVIDERS = `${ENV_PREFIX}ENABLED_PROVIDERS`;

/**
 * Parse a positive-integer env override. Any set value (including '') must be
 * all digits and >= 1; otherwise the misconfiguration is reported with the
 * exact key so the user can fix or unset it.
 */
function positiveIntEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new ConfigError(
      `${key} must be a positive integer, got "${raw}"`,
      `set ${key} to a positive integer or unset it`,
    );
  }
  return Number(raw);
}

const BOOL_TRUE: ReadonlySet<string> = new Set(['1', 'true', 'on', 'yes']);
const BOOL_FALSE: ReadonlySet<string> = new Set(['0', 'false', 'off', 'no']);

/**
 * Parse a boolean env override: `1|true|on|yes` and `0|false|off|no`
 * (case-insensitive, surrounding whitespace ignored). Any other set value,
 * '' included, is a misconfiguration named by key.
 */
function boolEnv(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (BOOL_TRUE.has(value)) return true;
  if (BOOL_FALSE.has(value)) return false;
  throw new ConfigError(
    `${key} must be one of 1, true, on, yes, 0, false, off, no; got "${raw}"`,
    `set ${key} to 1 or 0, or unset it`,
  );
}

/** A set, non-empty env value, or undefined for both unset and ''. */
function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** A value as it appears in an error message: JSON-quoted and clipped to 200 characters. */
function quoteClipped(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

/**
 * Where the job store lives. Precedence: `SIDEQUEST_STATE_DIR` (must be
 * absolute, used as given), then the config file's `stateDir` when given,
 * then `XDG_STATE_HOME/sidequest-mcp` when `XDG_STATE_HOME` is absolute (a
 * relative value is ignored, as the XDG spec requires), then
 * `HOME/.local/state/sidequest-mcp`, else undefined. Pure: nothing is checked
 * on disk, so a missing HOME never breaks startup.
 */
export function resolveStateDir(env: NodeJS.ProcessEnv, fileStateDir?: string): string | undefined {
  const override = nonEmpty(env[ENV_STATE_DIR]);
  if (override !== undefined) {
    if (!isAbsolute(override)) {
      throw new ConfigError(
        `${ENV_STATE_DIR} must be an absolute path, got "${override}"`,
        `set ${ENV_STATE_DIR} to an absolute directory or unset it`,
      );
    }
    return override;
  }
  if (fileStateDir !== undefined) return fileStateDir;
  const xdgStateHome = nonEmpty(env.XDG_STATE_HOME);
  if (xdgStateHome !== undefined && isAbsolute(xdgStateHome)) {
    return join(xdgStateHome, STATE_DIR_NAME);
  }
  const home = nonEmpty(env.HOME);
  if (home !== undefined && isAbsolute(home)) {
    return join(home, '.local', 'state', STATE_DIR_NAME);
  }
  return undefined;
}

/**
 * Where the config file is looked for. Precedence: `SIDEQUEST_CONFIG` (must
 * be absolute, used as given; '' means unset), then
 * `XDG_CONFIG_HOME/sidequest-mcp/config.json` when `XDG_CONFIG_HOME` is
 * absolute (a relative value is ignored, XDG spec), then
 * `HOME/.config/sidequest-mcp/config.json`, else undefined (no file is read).
 * Pure: nothing is checked on disk.
 */
export function resolveConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  const override = nonEmpty(env[ENV_CONFIG]);
  if (override !== undefined) {
    if (!isAbsolute(override)) {
      throw new ConfigError(
        `${ENV_CONFIG} must be an absolute path, got "${override}"`,
        `set ${ENV_CONFIG} to an absolute file or unset it`,
      );
    }
    return override;
  }
  const xdgConfigHome = nonEmpty(env.XDG_CONFIG_HOME);
  if (xdgConfigHome !== undefined && isAbsolute(xdgConfigHome)) {
    return join(xdgConfigHome, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
  }
  const home = nonEmpty(env.HOME);
  if (home !== undefined && isAbsolute(home)) {
    return join(home, '.config', CONFIG_DIR_NAME, CONFIG_FILE_NAME);
  }
  return undefined;
}

/**
 * Reads the config file text, or returns undefined when there is no file at
 * `path`. It may also throw an errno-style error (`code: 'ENOENT'` is treated
 * as no file, anything else becomes a `ConfigError` naming the path and the
 * code); tests inject one so the unit suite never touches the disk.
 */
export type ConfigFileReader = (path: string) => string | undefined;

const defaultReadFile: ConfigFileReader = (path) => readFileSync(path, 'utf8');

/** Read through `read`, mapping the outcomes described on `ConfigFileReader`; `explicit` = the path came from SIDEQUEST_CONFIG. */
function readConfigText(path: string, read: ConfigFileReader, explicit: boolean): string | undefined {
  let text: string | undefined;
  try {
    text = read(path);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    const code = (err as { code?: unknown }).code;
    if (code === 'ENOENT') {
      text = undefined;
    } else {
      const reason = typeof code === 'string' ? code : err instanceof Error ? err.message : String(err);
      throw new ConfigError(
        `${path}: cannot read the config file (${reason})`,
        `fix the permissions of ${path}, move it, or point ${ENV_CONFIG} elsewhere`,
      );
    }
  }
  if (text === undefined && explicit) {
    throw new ConfigError(
      `${ENV_CONFIG} points at a missing file "${path}"`,
      `set ${ENV_CONFIG} to an existing absolute file or unset it`,
    );
  }
  return text;
}

const positiveInt = z.number().int().min(1);
const absolutePath = z
  .string()
  .min(1)
  .refine((value) => isAbsolute(value), 'must be an absolute path');
const modelName = z
  .string()
  .min(1)
  .max(200)
  .regex(MODEL_NAME_PATTERN, 'must be a model name: letters, digits and . _ : / - only, not starting with -');

/** The validated file shape: every key optional, unknown keys rejected (D027). `healthCacheMs` is not a file key. */
const CONFIG_FILE_SCHEMA = z.strictObject({
  outputCap: positiveInt.optional(),
  binDirs: z.array(absolutePath).optional(),
  binPaths: z.strictObject({ codex: absolutePath.optional(), agy: absolutePath.optional() }).optional(),
  healthTimeoutMs: positiveInt.optional(),
  askTimeoutMs: positiveInt.optional(),
  stateDir: absolutePath.optional(),
  clipboard: z.boolean().optional(),
  importMaxBytes: positiveInt.optional(),
  enabledProviders: z.array(z.string().min(1)).min(1).optional(),
  providers: z
    .record(
      z.string(),
      z.strictObject({ defaultModel: modelName.optional(), defaultEffort: z.enum(EFFORT_LEVELS).optional() }),
    )
    .optional(),
});

/** The partial, validated contents of a config file. */
export type ConfigFile = z.infer<typeof CONFIG_FILE_SCHEMA>;

type FileIssue = z.ZodError['issues'][number];

/** The value at `path` inside `root`, or undefined. */
function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** The first zod issue as a `ConfigError` naming the file path and the dotted key. */
function fileIssueError(issue: FileIssue, root: unknown, path: string): ConfigError {
  const key = issue.path.map(String).join('.');
  if (issue.code === 'unrecognized_keys') {
    const unknownKey = issue.keys[0] ?? '';
    const name = key.length > 0 ? `${key}.${unknownKey}` : unknownKey;
    return new ConfigError(`${path}: unknown key "${name}"`, `remove "${name}" from ${path}`);
  }
  const value = valueAt(root, issue.path);
  const got = value === undefined ? '' : ` (got ${quoteClipped(value)})`;
  return new ConfigError(`${path}: ${key} ${issue.message}${got}`, `fix ${key} in ${path} or remove it`);
}

function unknownProviderInFile(path: string, key: string, id: string, known: readonly string[]): ConfigError {
  const ids = known.join(', ');
  return new ConfigError(`${path}: ${key} names unknown provider ${quoteClipped(id)}; valid ids: ${ids}`, `use one of ${ids}`);
}

/**
 * Parse and validate the text of a config file at `path` (used only in
 * messages). Malformed JSON, a non-object root, an unknown key, a wrong type,
 * a relative path entry and, when `knownProviderIds` is given, an unknown
 * provider id in `enabledProviders` or `providers` are all `ConfigError`s
 * naming the path and the key.
 */
export function parseConfigFile(text: string, path: string, knownProviderIds?: readonly string[]): ConfigFile {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`${path}: invalid JSON: ${reason}`, `fix the JSON in ${path}`);
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new ConfigError(
      `${path}: the config file must be a JSON object, got ${quoteClipped(root)}`,
      `make ${path} a JSON object with the documented keys, or delete it`,
    );
  }
  const parsed = CONFIG_FILE_SCHEMA.safeParse(root);
  if (!parsed.success) {
    const first = parsed.error.issues[0] as FileIssue | undefined;
    if (first === undefined) throw new ConfigError(`${path}: invalid config file`, `fix ${path}`);
    throw fileIssueError(first, root, path);
  }
  const file = parsed.data;
  if (knownProviderIds !== undefined) {
    for (const id of file.enabledProviders ?? []) {
      if (!knownProviderIds.includes(id)) throw unknownProviderInFile(path, 'enabledProviders', id, knownProviderIds);
    }
    for (const id of Object.keys(file.providers ?? {})) {
      if (!knownProviderIds.includes(id)) throw unknownProviderInFile(path, `providers.${id}`, id, knownProviderIds);
    }
  }
  return file;
}

/** The env override of a provider's `defaultModel` / `defaultEffort`: `providerEnvKey('codex-cli', 'MODEL')` is `SIDEQUEST_CODEX_CLI_MODEL`. */
export function providerEnvKey(id: string, kind: 'MODEL' | 'EFFORT'): string {
  return `${ENV_PREFIX}${id.toUpperCase().replaceAll('-', '_')}_${kind}`;
}

/** Whether `id` may be used: every provider when `enabledProviders` is undefined, else only the listed ones. */
export function isProviderEnabled(cfg: Config, id: string): boolean {
  return cfg.enabledProviders === undefined || cfg.enabledProviders.includes(id);
}

/**
 * `SIDEQUEST_ENABLED_PROVIDERS` as a de-duplicated id list: split on ',',
 * trimmed, empty entries dropped. A set value must name at least one id, and
 * every id must be known when `knownProviderIds` is given.
 */
function enabledProvidersFromEnv(env: NodeJS.ProcessEnv, known: readonly string[] | undefined): string[] | undefined {
  const raw = env[ENV_ENABLED_PROVIDERS];
  if (raw === undefined) return undefined;
  const ids = [...new Set(raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0))];
  if (ids.length === 0) {
    throw new ConfigError(
      `${ENV_ENABLED_PROVIDERS} must list at least one provider id, got ${quoteClipped(raw)}`,
      `set ${ENV_ENABLED_PROVIDERS} to a comma-separated list of provider ids or unset it`,
    );
  }
  if (known !== undefined) {
    for (const id of ids) {
      if (!known.includes(id)) {
        throw new ConfigError(
          `${ENV_ENABLED_PROVIDERS} names unknown provider ${quoteClipped(id)}; valid ids: ${known.join(', ')}`,
          `set ${ENV_ENABLED_PROVIDERS} to a comma-separated list of ${known.join(', ')}`,
        );
      }
    }
  }
  return ids;
}

const PROVIDER_ENV_KEY = new RegExp(`^${ENV_PREFIX}([A-Z0-9_]+)_(MODEL|EFFORT)$`);

function isEffort(value: string): value is Effort {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * The file's `providers` with every `SIDEQUEST_<ID>_MODEL` /
 * `SIDEQUEST_<ID>_EFFORT` override applied. `<ID>` maps back to the provider
 * id by lower-casing and `_` -> `-` (ids are kebab-case, so this is a
 * bijection); keys are scanned in sorted order so the first error is stable.
 */
function providersFromEnv(
  env: NodeJS.ProcessEnv,
  fromFile: Readonly<Record<string, ProviderDefaults>>,
  known: readonly string[] | undefined,
): Record<string, ProviderDefaults> {
  const result: Record<string, ProviderDefaults> = {};
  for (const [id, defaults] of Object.entries(fromFile)) result[id] = { ...defaults };
  for (const key of Object.keys(env).sort()) {
    const match = key.match(PROVIDER_ENV_KEY);
    const raw = env[key];
    if (match === null || raw === undefined) continue;
    const id = match[1].toLowerCase().replaceAll('_', '-');
    const kind = match[2] as 'MODEL' | 'EFFORT';
    if (known !== undefined && !known.includes(id)) {
      throw new ConfigError(
        `${key} names unknown provider "${id}"; valid ids: ${known.join(', ')}`,
        `rename ${key} to one of ${known.map((k) => providerEnvKey(k, kind)).join(', ')} or unset it`,
      );
    }
    const current = result[id] ?? {};
    if (kind === 'MODEL') {
      if (raw.length < 1 || raw.length > 200 || !MODEL_NAME_PATTERN.test(raw)) {
        throw new ConfigError(
          `${key} must be a model name (letters, digits and . _ : / - only, not starting with -), got ${quoteClipped(raw)}`,
          `set ${key} to a valid model name or unset it`,
        );
      }
      result[id] = { ...current, defaultModel: raw };
    } else {
      if (!isEffort(raw)) {
        throw new ConfigError(
          `${key} must be one of ${EFFORT_LEVELS.join(', ')}; got ${quoteClipped(raw)}`,
          `set ${key} to one of ${EFFORT_LEVELS.join(', ')} or unset it`,
        );
      }
      result[id] = { ...current, defaultEffort: raw };
    }
  }
  return result;
}

export interface LoadConfigOptions {
  /** Registry ids; when given, every provider id in the file or the env must be one of them. */
  knownProviderIds?: readonly string[];
  /** Replaces the disk read (tests); defaults to `readFileSync`. */
  readFile?: ConfigFileReader;
}

/**
 * Build the runtime config: `DEFAULT_CONFIG` < the config file (read through
 * `opts.readFile` only when `resolveConfigPath` yields a path) < the
 * `SIDEQUEST_*` environment, key by key. The only I/O is that one file read;
 * nothing is created and the bin paths and state dir are not checked (the
 * provider health check and the job store do that). `SIDEQUEST_BIN_DIRS` set
 * to '' disables the fallback dirs entirely (D022), even when the file lists
 * some, which is how the tests get a machine with no CLIs.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: LoadConfigOptions = {}): Config {
  const path = resolveConfigPath(env);
  const explicit = nonEmpty(env[ENV_CONFIG]) !== undefined;
  let text: string | undefined;
  let file: ConfigFile = {};
  if (path !== undefined) {
    text = readConfigText(path, opts.readFile ?? defaultReadFile, explicit);
    if (text !== undefined) file = parseConfigFile(text, path, opts.knownProviderIds);
  }

  const binDirsRaw = env[ENV_BIN_DIRS];
  const binDirs =
    binDirsRaw === undefined
      ? [...(file.binDirs ?? DEFAULT_CONFIG.binDirs)]
      : binDirsRaw.split(':').filter((dir) => dir.length > 0);

  const binPaths: Config['binPaths'] = { ...file.binPaths };
  const codexBin = env[ENV_CODEX_BIN];
  if (codexBin) binPaths.codex = codexBin;
  const agyBin = env[ENV_AGY_BIN];
  if (agyBin) binPaths.agy = agyBin;

  return {
    outputCap: positiveIntEnv(env, ENV_OUTPUT_CAP, file.outputCap ?? DEFAULT_CONFIG.outputCap),
    binDirs,
    binPaths,
    healthTimeoutMs: positiveIntEnv(env, ENV_HEALTH_TIMEOUT_MS, file.healthTimeoutMs ?? DEFAULT_CONFIG.healthTimeoutMs),
    healthCacheMs: DEFAULT_CONFIG.healthCacheMs,
    askTimeoutMs: positiveIntEnv(env, ENV_ASK_TIMEOUT_MS, file.askTimeoutMs ?? DEFAULT_CONFIG.askTimeoutMs),
    // Always assigned (even when undefined) so a strict deepEqual against
    // DEFAULT_CONFIG sees the same key set; same for enabledProviders.
    stateDir: resolveStateDir(env, file.stateDir),
    clipboard: boolEnv(env, ENV_CLIPBOARD, file.clipboard ?? DEFAULT_CONFIG.clipboard),
    importMaxBytes: positiveIntEnv(env, ENV_IMPORT_MAX_BYTES, file.importMaxBytes ?? DEFAULT_CONFIG.importMaxBytes),
    enabledProviders: enabledProvidersFromEnv(env, opts.knownProviderIds) ?? file.enabledProviders,
    providers: providersFromEnv(env, file.providers ?? {}, opts.knownProviderIds),
    configFile: { path, loaded: text !== undefined },
  };
}
