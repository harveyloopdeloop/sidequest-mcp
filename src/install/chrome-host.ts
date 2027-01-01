import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultManifestPath, EXTENSION_ID_PATTERN, FIXED_EXTENSION_ID, extensionIdFromKey, readExtensionKey } from './extension-id.ts';

/**
 * The `install-chrome-host` subcommand (D032, R025). Chrome launched from the
 * Dock has a minimal PATH (L002), so it cannot start `node` by name: the
 * command writes a POSIX sh wrapper with two absolute paths baked in (the
 * node binary and `dist/host/index.js`) under the user's XDG data dir, and
 * the Chrome host manifest `com.harveyloop.sidequest_mcp.json` that points at
 * the wrapper with `allowed_origins` for one extension id. The node path
 * prefers the PATH `node` whose realpath is the running node (on Homebrew
 * that is the `/opt/homebrew/bin/node` symlink, which survives `brew upgrade
 * node`; the Cellar path does not). Both files are written temp-then-rename,
 * re-running is byte-identical, `--uninstall` removes exactly the two files.
 * Only Google Chrome on macOS is supported in M005; any other platform is
 * named in the error and `--hosts-dir` lets the user point at another
 * browser's NativeMessagingHosts directory. The host must come from a global
 * npm install or a clone (D042, R027): a host path under the npx cache
 * (`_npx`) is refused before anything is written, because npm evicts that
 * directory. Both routes have the built `extension/` directory next to
 * `dist/`, so the report ends with the directory to load in Chrome; a copy
 * without `extension/manifest.json` falls back to the id of the committed
 * key, `FIXED_EXTENSION_ID`.
 *
 * Nothing here spawns a process. Success output goes through `writeSync(1,
 * …)` (the entry point never touches `process.stdout`: on the serve path fd 1
 * is the MCP wire); usage and errors go through the injected stderr sink
 * (`console.error` in production). Every piece is exported for unit tests.
 */

/** Name of the host in the Chrome manifest and of the manifest file (`<name>.json`). */
export const HOST_NAME = 'com.harveyloop.sidequest_mcp';
/** File name of the wrapper inside the data dir. */
export const WRAPPER_FILE = 'chrome-host.sh';
/** Directory name below `XDG_DATA_HOME` (or `~/.local/share`). */
export const DATA_DIR_NAME = 'sidequest-mcp';
/** File name of the Chrome host manifest inside the NativeMessagingHosts directory. */
export const MANIFEST_FILE = `${HOST_NAME}.json`;
/** `description` field of the host manifest. */
export const HOST_DESCRIPTION = 'sidequest-mcp native messaging host (research job store bridge)';
/** The one-line synopsis the entry point and the usage error print. */
export const INSTALL_USAGE = 'sidequest-mcp install-chrome-host [--extension-id <id>] [--hosts-dir <dir>] [--uninstall]';
/** Google Chrome's per-user NativeMessagingHosts directory on macOS, below HOME. */
export const CHROME_HOSTS_DIR_DARWIN = ['Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'] as const;
/**
 * The path segment npm's exec cache puts between the cache root and the
 * package: `<npm cache>/_npx/<16 hex>/node_modules/sidequest-mcp/dist/host/index.js`
 * is the observed layout of `npx -y sidequest-mcp`. npm evicts that directory,
 * so a wrapper baked with such a host path would die later (D042). `_npx` is
 * always a whole segment, so `split(sep).includes(...)` is an exact test, and
 * `hostPath` comes from `fileURLToPath(import.meta.url)`, which Node realpaths,
 * so the path tested is the cache's real one.
 */
const NPX_CACHE_SEGMENT = '_npx';

/** A command-line mistake: exit 2, nothing written, usage printed. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** An environment or filesystem failure: exit 1 with a message naming the platform, variable or path. */
export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallError';
  }
}

export interface InstallOptions {
  /** The extension id for `allowed_origins`; absent = derive it from the extension manifest, or `FIXED_EXTENSION_ID` when that file is not on disk. */
  extensionId?: string;
  uninstall: boolean;
  /** An absolute NativeMessagingHosts directory that replaces the platform default (no platform check). */
  hostsDir?: string;
}

/** Parse the arguments after `install-chrome-host`; any mistake is a `UsageError`. */
export function parseInstallArgs(argv: readonly string[]): InstallOptions {
  const options: InstallOptions = { uninstall: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    switch (arg) {
      case '--extension-id': {
        if (options.extensionId !== undefined) throw new UsageError(`${arg} given twice`);
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
        if (!EXTENSION_ID_PATTERN.test(value)) {
          throw new UsageError(`invalid extension id "${value}": expected 32 letters a-p, as chrome://extensions shows`);
        }
        options.extensionId = value;
        index += 1;
        break;
      }
      case '--hosts-dir': {
        if (options.hostsDir !== undefined) throw new UsageError(`${arg} given twice`);
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
        if (!isAbsolute(value)) throw new UsageError(`${arg} must be an absolute directory, got "${value}"`);
        options.hostsDir = value;
        index += 1;
        break;
      }
      case '--uninstall': {
        if (options.uninstall) throw new UsageError(`${arg} given twice`);
        options.uninstall = true;
        break;
      }
      default:
        throw new UsageError(`unknown argument "${arg}"`);
    }
  }
  return options;
}

function absoluteEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && value.length > 0 && isAbsolute(value) ? value : undefined;
}

function describeHome(env: NodeJS.ProcessEnv): string {
  const home = env.HOME;
  if (home === undefined || home.length === 0) return 'HOME is not set';
  return `HOME is "${home}", not an absolute path`;
}

/** `$XDG_DATA_HOME/sidequest-mcp` when `XDG_DATA_HOME` is absolute, else `$HOME/.local/share/sidequest-mcp`, else an `InstallError` naming HOME. */
export function dataDir(env: NodeJS.ProcessEnv): string {
  const xdg = absoluteEnv(env, 'XDG_DATA_HOME');
  if (xdg !== undefined) return join(xdg, DATA_DIR_NAME);
  const home = absoluteEnv(env, 'HOME');
  if (home !== undefined) return join(home, '.local', 'share', DATA_DIR_NAME);
  throw new InstallError(`${describeHome(env)}; set HOME or XDG_DATA_HOME to an absolute directory`);
}

/**
 * The directory of the Chrome host manifest: `override` when the user named
 * one (no platform check: they know their browser), else Google Chrome's
 * per-user directory on macOS, else an `InstallError` naming the platform.
 */
export function chromeHostsDir(env: NodeJS.ProcessEnv, platform: string, override?: string): string {
  if (override !== undefined) return override;
  if (platform !== 'darwin') {
    throw new InstallError(
      `unsupported platform "${platform}": only Google Chrome on macOS is supported in this version; ` +
        "pass --hosts-dir <dir> with your browser's NativeMessagingHosts directory",
    );
  }
  const home = absoluteEnv(env, 'HOME');
  if (home === undefined) throw new InstallError(`${describeHome(env)}; set HOME or pass --hosts-dir <dir>`);
  return join(home, ...CHROME_HOSTS_DIR_DARWIN);
}

/**
 * The node path to bake into the wrapper: the first `<dir>/node` over the
 * absolute PATH entries whose realpath equals the realpath of `execPath`
 * (a stable symlink such as `/opt/homebrew/bin/node`), else `execPath`
 * itself. A candidate whose realpath throws (absent, broken link, no
 * permission) is skipped; if `execPath` itself cannot be resolved it is used
 * as given.
 */
export function chooseNodePath(
  pathVar: string | undefined,
  execPath: string,
  realpath: (path: string) => string = realpathSync,
): string {
  let target: string;
  try {
    target = realpath(execPath);
  } catch {
    return execPath;
  }
  for (const dir of (pathVar ?? '').split(delimiter)) {
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'node');
    try {
      if (realpath(candidate) === target) return candidate;
    } catch {
      // not a node binary here; try the next PATH entry
    }
  }
  return execPath;
}

/** `path` inside sh double quotes, with the four characters that are special there escaped. */
function shQuote(path: string): string {
  return `"${path.replace(/[\\"$`]/g, '\\$&')}"`;
}

/** The wrapper text: `#!/bin/sh`, one comment, then `exec "<node>" "<host>" "$@"` (the `"$@"` forwards the origin argument Chrome passes). */
export function renderWrapper(nodePath: string, hostPath: string): string {
  return [
    '#!/bin/sh',
    '# Written by `sidequest-mcp install-chrome-host`. Chrome starts this file with a minimal PATH, so both paths are absolute.',
    `exec ${shQuote(nodePath)} ${shQuote(hostPath)} "$@"`,
    '',
  ].join('\n');
}

/** The host manifest as pretty JSON with a trailing newline: name, description, path, type and exactly one origin. */
export function renderManifest(wrapperPath: string, extensionId: string): string {
  const manifest = {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export interface InstallDeps {
  env: NodeJS.ProcessEnv;
  /** `process.platform` in production; a string so tests can inject another platform. */
  platform: string;
  execPath: string;
  /** Absolute path of the built host, baked into the wrapper. */
  hostPath: string;
  /** Absolute path of the extension manifest the default id is derived from; its directory is the one to load in Chrome. */
  manifestPath: string;
  /** One stdout line without its newline (the success report). */
  stdout: (line: string) => void;
  /** One stderr line without its newline (usage, errors, warnings). */
  stderr: (line: string) => void;
}

/** `dist/host/index.js` next to this module's directory (`dist/install/` -> `dist/host/`). */
export function defaultHostPath(): string {
  return fileURLToPath(new URL('../host/index.js', import.meta.url));
}

/** Write every byte of one line to fd 1 synchronously; a non-blocking pipe's EAGAIN and partial writes are retried. */
function writeStdoutLine(line: string): void {
  const data = Buffer.from(`${line}\n`, 'utf8');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let offset = 0;
  while (offset < data.length) {
    try {
      offset += writeSync(1, data, offset, data.length - offset);
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EAGAIN') throw err;
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}

/** The production half of `InstallDeps`; the entry point spreads it after `env`, `platform` and `execPath`. */
export function defaultInstallDeps(): Pick<InstallDeps, 'hostPath' | 'manifestPath' | 'stdout' | 'stderr'> {
  return {
    hostPath: defaultHostPath(),
    manifestPath: defaultManifestPath(),
    stdout: writeStdoutLine,
    stderr: (line) => console.error(line),
  };
}

function errnoCode(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : err instanceof Error ? err.message : String(err);
}

/** Write `text` to `target` through a sibling temp file and a rename; the failure names the target path. */
function writeAtomic(target: string, text: string, mode: number): void {
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, text, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new InstallError(`cannot write ${target}: ${errnoCode(err)}`);
  }
}

function makeDir(dir: string, mode?: number): void {
  try {
    mkdirSync(dir, mode === undefined ? { recursive: true } : { recursive: true, mode });
  } catch (err) {
    throw new InstallError(`cannot create ${dir}: ${errnoCode(err)}`);
  }
}

/** Remove each file if present (ENOENT tolerated, never a directory) and report `removed:` or `absent:` per path. */
function uninstall(paths: readonly string[], deps: InstallDeps): number {
  for (const path of paths) {
    try {
      unlinkSync(path);
      deps.stdout(`removed: ${path}`);
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ENOENT') {
        deps.stderr(`error: cannot remove ${path}: ${code}`);
        return 1;
      }
      deps.stdout(`absent: ${path}`);
    }
  }
  return 0;
}

/**
 * Run the subcommand and return the exit code: 2 for a usage error (nothing
 * written), 1 for an unsupported platform, a missing HOME, a host path under
 * the npx cache (`_npx`, nothing written), an extension manifest that is
 * present but unreadable, or a failed write (the message names the path), 0
 * after both files are in place or after `--uninstall`. Without
 * `--extension-id`, an extension manifest that is not on disk means
 * `FIXED_EXTENSION_ID`; a present manifest stays authoritative.
 */
export function runInstallChromeHost(argv: readonly string[], deps: InstallDeps): number {
  let options: InstallOptions;
  try {
    options = parseInstallArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    deps.stderr(`error: ${err.message}`);
    deps.stderr(`usage: ${INSTALL_USAGE}`);
    return 2;
  }

  let wrapperPath: string;
  let manifestFile: string;
  try {
    wrapperPath = join(dataDir(deps.env), WRAPPER_FILE);
    manifestFile = join(chromeHostsDir(deps.env, deps.platform, options.hostsDir), MANIFEST_FILE);
  } catch (err) {
    if (!(err instanceof InstallError)) throw err;
    deps.stderr(`error: ${err.message}`);
    return 1;
  }

  if (options.uninstall) return uninstall([wrapperPath, manifestFile], deps);

  // Refused before any directory or file exists: npm evicts the npx cache, so
  // a wrapper pointing into it would break later without a trace (D042).
  if (deps.hostPath.split(sep).includes(NPX_CACHE_SEGMENT)) {
    deps.stderr(
      `error: this copy of sidequest-mcp runs from the npx cache (${deps.hostPath}), which npm evicts, so its host path cannot be baked into the wrapper; ` +
        'install it with npm install -g sidequest-mcp and run sidequest-mcp install-chrome-host, or run node dist/index.js install-chrome-host from a clone',
    );
    return 1;
  }

  const hasExtension = existsSync(deps.manifestPath);
  let extensionId = options.extensionId;
  if (extensionId === undefined) {
    if (!hasExtension) {
      // A copy without the extension directory has no manifest to derive the
      // id from: the id of the committed key is used (the `extension id:` and
      // `next:` report lines show it). A manifest that is present stays
      // authoritative, and a present-but-broken one is still an error.
      extensionId = FIXED_EXTENSION_ID;
    } else {
      try {
        extensionId = extensionIdFromKey(readExtensionKey(deps.manifestPath));
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        deps.stderr(`error: ${reason}; pass --extension-id <id> with the id chrome://extensions shows for the loaded extension`);
        return 1;
      }
    }
  }

  const nodePath = chooseNodePath(deps.env.PATH, deps.execPath);
  if (!existsSync(deps.hostPath)) {
    deps.stderr(`warning: ${deps.hostPath} does not exist yet; run npm run build before the extension can reach the host`);
  }

  try {
    makeDir(dirname(wrapperPath), 0o755);
    makeDir(dirname(manifestFile));
    writeAtomic(wrapperPath, renderWrapper(nodePath, deps.hostPath), 0o755);
    writeAtomic(manifestFile, renderManifest(wrapperPath, extensionId), 0o644);
  } catch (err) {
    if (!(err instanceof InstallError)) throw err;
    deps.stderr(`error: ${err.message}`);
    return 1;
  }

  deps.stdout(`wrapper: ${wrapperPath}`);
  deps.stdout(`manifest: ${manifestFile}`);
  deps.stdout(`node: ${nodePath}`);
  deps.stdout(`host: ${deps.hostPath}`);
  deps.stdout(`extension id: ${extensionId}`);
  deps.stdout(
    hasExtension
      ? `next: open chrome://extensions, enable Developer mode, press Load unpacked and choose ${dirname(deps.manifestPath)}; it must show the extension id above`
      : 'next: this copy has no extension/ directory; install it with npm install -g sidequest-mcp and run sidequest-mcp install-chrome-host again',
  );
  return 0;
}
