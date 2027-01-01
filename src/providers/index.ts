import { ENV_CONFIG, ENV_ENABLED_PROVIDERS, isProviderEnabled, type Config } from '../config.ts';
import { ProviderNotAvailable } from '../errors.ts';
import type { ProviderIdTuple } from '../tools/schemas.ts';
import { chatgptApp } from './chatgpt-app.ts';
import { claudeApp } from './claude-app.ts';
import { codexCli } from './codex-cli.ts';
import { geminiApp } from './gemini-app.ts';
import { geminiCli } from './gemini-cli.ts';
import type { ProviderModule } from './types.ts';

export * from './types.ts';

/** The registry, in the fixed order `list_providers` reports them. */
export const providers: readonly ProviderModule[] = [codexCli, geminiCli, chatgptApp, geminiApp, claudeApp];

const KEBAB_CASE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * The provider ids of a registry as the non-empty tuple `z.enum` needs.
 * Throws when the registry cannot be served: empty, a duplicate id, or an id
 * that is not kebab-case. `createServer` reuses it for an injected registry.
 */
export function buildProviderIds(list: readonly ProviderModule[]): ProviderIdTuple {
  const ids = list.map((p) => p.id);
  const [first, ...rest] = ids;
  const valid =
    first !== undefined &&
    ids.every((id) => KEBAB_CASE_ID.test(id)) &&
    new Set(ids).size === ids.length;
  if (!valid) {
    throw new Error('provider registry is empty, has duplicate ids or a non-kebab-case id');
  }
  return [first, ...rest];
}

export const providerIds: ProviderIdTuple = buildProviderIds(providers);

/** Look a provider up by id; an unknown id is a `ProviderNotAvailable` tool error, not a crash. */
export function getProvider(id: string, from: readonly ProviderModule[] = providers): ProviderModule {
  const provider = from.find((p) => p.id === id);
  if (!provider) {
    throw new ProviderNotAvailable(`unknown provider "${id}"`, 'call list_providers for the valid provider ids');
  }
  return provider;
}

/**
 * How a message names the config file: the path the loader looked at (set
 * whenever HOME, XDG_CONFIG_HOME or SIDEQUEST_CONFIG resolved one, whether or
 * not the file exists) or, with no path at all, the generic pointer. Shared
 * by `requireEnabled` and the `list_providers` disabled line so both name
 * the same place.
 */
export function configFileLabel(cfg: Config): string {
  return cfg.configFile.path ?? `the config file (${ENV_CONFIG})`;
}

/**
 * The call-time gate behind `enabledProviders` (D028). `ask` and
 * `research_start` call it right after `getProvider`, before any capability
 * or health check, so a disabled provider is reported as disabled (not as
 * handoff-only or not installed) and nothing is spawned. The tool schema's
 * provider enum is unchanged: a disabled id is still a valid argument.
 * `research_status`, `research_result` and `research_import` never call
 * this, so a job started before its provider was disabled stays readable.
 * Message and fix are constant templates over the id and the file path.
 */
export function requireEnabled(cfg: Config, provider: ProviderModule): void {
  if (isProviderEnabled(cfg, provider.id)) return;
  throw new ProviderNotAvailable(
    `${provider.id} is disabled by enabledProviders`,
    `add ${provider.id} to enabledProviders in ${configFileLabel(cfg)} or include it in ${ENV_ENABLED_PROVIDERS}`,
  );
}
