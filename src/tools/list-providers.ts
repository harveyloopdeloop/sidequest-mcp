import type { ServerContext } from '@modelcontextprotocol/server';
import { ENV_ENABLED_PROVIDERS, isProviderEnabled, type Config } from '../config.ts';
import type { ToolResult } from '../errors.ts';
import { configFileLabel } from '../providers/index.ts';
import { capabilitiesOf, type AuthKind, type Capability, type ProviderModule } from '../providers/types.ts';
import { okResult, withToolErrors } from './result.ts';
import type { ListProvidersArgs } from './schemas.ts';

/** What `createServer` hands the handler: the registry, a lazy config and the environment to spawn with. */
export interface ListProvidersDeps {
  registry: readonly ProviderModule[];
  /** Called on every tool call, never at startup, so a bad env value is a tool error, not a crash. */
  config: () => Config;
  env: NodeJS.ProcessEnv;
}

/**
 * One row of the `list_providers` result. `enabled` reflects the config's
 * `enabledProviders` / `SIDEQUEST_ENABLED_PROVIDERS`; a disabled provider is
 * not health-checked (nothing is spawned for it) and reports `ok: false` with
 * the fixed disabled line. `resolvedPath` is present only when a CLI binary
 * was found.
 */
export interface ProviderStatus {
  id: string;
  displayName: string;
  auth: AuthKind;
  capabilities: Capability[];
  enabled: boolean;
  ok: boolean;
  line: string;
  resolvedPath?: string;
}

/** The `config` block of the result: where the config file was looked for (null when no HOME, XDG_CONFIG_HOME or SIDEQUEST_CONFIG) and whether one was read. */
export interface ConfigStatus {
  path: string | null;
  loaded: boolean;
}

export type ListProvidersHandler = (args: ListProvidersArgs, ctx: ServerContext) => Promise<ToolResult>;

/** The fixed line of a disabled row; only the provider id and the configured file path are interpolated. */
function disabledLine(cfg: Config, id: string): string {
  return `disabled (enabledProviders); add ${id} to enabledProviders in ${configFileLabel(cfg)} or to ${ENV_ENABLED_PROVIDERS}`;
}

/**
 * The real `list_providers`: every provider in registry order with `enabled`
 * and, for the enabled ones, its health checked concurrently. `line` comes
 * from each module's `healthcheck`, whose strings are fixed templates
 * (src/providers/cli-health.ts), or from the disabled template here, so
 * nothing a CLI prints can reach the client. The config is loaded lazily
 * here: a bad file or env value surfaces as a `ConfigError` tool result
 * naming the key instead of killing the server, and it is raised before any
 * health check spawns a process. The `config` block tells the user which
 * file the server read (or would read), so "my edit did nothing" is
 * diagnosable from the tool result alone.
 */
export function listProvidersHandler(deps: ListProvidersDeps): ListProvidersHandler {
  return withToolErrors(async (_args: ListProvidersArgs, ctx: ServerContext) => {
    const cfg = deps.config();
    const providers = await Promise.all(
      deps.registry.map(async (p): Promise<ProviderStatus> => {
        const base = { id: p.id, displayName: p.displayName, auth: p.auth, capabilities: capabilitiesOf(p) };
        if (!isProviderEnabled(cfg, p.id)) {
          return { ...base, enabled: false, ok: false, line: disabledLine(cfg, p.id) };
        }
        const health = await p.healthcheck({ config: cfg, env: deps.env, signal: ctx.mcpReq.signal });
        const status: ProviderStatus = { ...base, enabled: true, ok: health.ok, line: health.line };
        if (health.resolvedPath !== undefined) status.resolvedPath = health.resolvedPath;
        return status;
      }),
    );
    const config: ConfigStatus = { path: cfg.configFile.path ?? null, loaded: cfg.configFile.loaded };
    return okResult({ ok: true, config, providers });
  });
}
