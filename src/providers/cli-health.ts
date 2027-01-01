import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { ENV_PREFIX } from '../config.ts';
import type { Health, ProviderContext } from './types.ts';

/**
 * Everything the health check needs to know about one CLI. The status
 * command is the ONLY argv this module ever spawns (the shim log in the
 * tests proves it), and its output is never read: the user's account
 * email that `agy login --status` prints can therefore never reach a
 * tool result (R010).
 */
export interface CliSpec {
  binName: 'codex' | 'agy';
  statusArgv: readonly string[];
  installCommand: string;
  loginCommand: string;
  configuredPathKey: 'codex' | 'agy';
}

export type BinResolution =
  | { path: string }
  | { error: 'not-found' }
  | { error: 'configured-not-executable'; path: string };

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the CLI binary (D022 order): an explicitly configured path wins and is
 * never fallen through (the user asked for that path, so a broken one is
 * reported as such); then each PATH entry; then `config.binDirs`.
 */
export function resolveBin(spec: CliSpec, ctx: ProviderContext): BinResolution {
  const configured = ctx.config.binPaths[spec.configuredPathKey];
  if (configured) {
    return isExecutableFile(configured)
      ? { path: configured }
      : { error: 'configured-not-executable', path: configured };
  }
  const pathDirs = (ctx.env.PATH ?? '').split(':').filter((dir) => dir.length > 0);
  for (const dir of [...pathDirs, ...ctx.config.binDirs]) {
    const candidate = join(dir, spec.binName);
    if (isExecutableFile(candidate)) return { path: candidate };
  }
  return { error: 'not-found' };
}

export type StatusOutcome =
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'timeout'; timeoutMs: number }
  | { kind: 'spawn-error'; code: string };

/**
 * Run the status command and report only how it ended. No shell, stdin
 * ignored, stdout and stderr ignored (nothing is captured, so nothing can
 * leak), SIGKILL after `timeoutMs`. `spawn`'s own `timeout` signals the
 * child only, which is enough for a status command; S02 adds `detached`
 * plus a process-group kill for `ask`.
 */
export function runStatus(
  path: string,
  argv: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<StatusOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: StatusOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const startedAt = performance.now();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(path, [...argv], {
        shell: false,
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env,
        windowsHide: true,
      });
    } catch (err) {
      settle({ kind: 'spawn-error', code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
      return;
    }

    child.on('error', (err) => {
      settle({ kind: 'spawn-error', code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
    });
    child.on('close', (code, signal) => {
      // Nothing else calls child.kill(), so `killed` means our timeout fired;
      // the elapsed-time check covers the kill arriving by another route.
      const elapsedMs = performance.now() - startedAt;
      if (signal === 'SIGKILL' && (child.killed || elapsedMs >= timeoutMs)) {
        settle({ kind: 'timeout', timeoutMs });
      } else {
        settle({ kind: 'exit', code, signal });
      }
    });
  });
}

function statusCommand(spec: CliSpec): string {
  return [spec.binName, ...spec.statusArgv].join(' ');
}

/**
 * The fixed one-line health text for every outcome. Every string here is a
 * constant template: no CLI output is ever interpolated.
 */
export function healthLine(spec: CliSpec, resolution: BinResolution, outcome?: StatusOutcome): string {
  if ('error' in resolution) {
    if (resolution.error === 'not-found') {
      return `${spec.binName} not found on PATH; install with \`${spec.installCommand}\`, then run \`${spec.loginCommand}\``;
    }
    const envKey = `${ENV_PREFIX}${spec.configuredPathKey.toUpperCase()}_BIN`;
    return `configured ${spec.binName} path ${resolution.path} is not an executable file (${envKey}); fix the path or unset it`;
  }
  if (!outcome) {
    return `status check failed (no outcome); run \`${statusCommand(spec)}\` yourself`;
  }
  switch (outcome.kind) {
    case 'exit': {
      if (outcome.code === 0) return 'ready';
      if (outcome.code === 1) return `not logged in; run \`${spec.loginCommand}\``;
      const reason = outcome.code !== null ? String(outcome.code) : (outcome.signal ?? 'unknown');
      return `status check failed (exit ${reason}); run \`${statusCommand(spec)}\` yourself`;
    }
    case 'timeout':
      return `status check timed out after ${outcome.timeoutMs} ms; run \`${statusCommand(spec)}\` yourself`;
    case 'spawn-error':
      return `status check could not start (${outcome.code}); check that ${resolution.path} is executable`;
  }
}

interface CacheEntry {
  at: number;
  value: Promise<Health>;
}

/** One entry per binary (not per provider): the same `codex` is the same health. */
const healthCache = new Map<CliSpec['binName'], CacheEntry>();

/** Drop every cached health result; tests call it before each case. */
export function clearHealthCache(): void {
  healthCache.clear();
}

async function computeHealth(spec: CliSpec, ctx: ProviderContext): Promise<Health> {
  const resolution = resolveBin(spec, ctx);
  let line: string;
  let resolvedPath: string | undefined;
  if ('error' in resolution) {
    line = healthLine(spec, resolution);
  } else {
    resolvedPath = resolution.path;
    // Spawn with the caller's env so the CLI finds its own HOME and config;
    // this code never opens those files (K002).
    const outcome = await runStatus(
      resolution.path,
      spec.statusArgv,
      ctx.config.healthTimeoutMs,
      ctx.env,
    );
    line = healthLine(spec, resolution, outcome);
  }
  console.error(`[sidequest-mcp] health ${spec.binName}: ${line}`);
  const health: Health = { ok: line === 'ready', line };
  if (resolvedPath !== undefined) health.resolvedPath = resolvedPath;
  return health;
}

/**
 * Health of one CLI, cached per binary for `config.healthCacheMs` so a
 * `list_providers` call (and a burst of them) spawns at most one status
 * process per binary within the window. Concurrent callers share the same
 * in-flight promise; a rejected promise is evicted so the next call retries.
 */
export function cliHealth(spec: CliSpec, ctx: ProviderContext): Promise<Health> {
  const now = Date.now();
  const cached = healthCache.get(spec.binName);
  if (cached && now - cached.at < ctx.config.healthCacheMs) return cached.value;

  const value = computeHealth(spec, ctx);
  const entry: CacheEntry = { at: now, value };
  healthCache.set(spec.binName, entry);
  value.catch(() => {
    if (healthCache.get(spec.binName) === entry) healthCache.delete(spec.binName);
  });
  return value;
}
