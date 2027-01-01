import type { ServerContext } from '@modelcontextprotocol/server';
import type { Config, ProviderDefaults } from '../config.ts';
import { CapabilityNotSupported, type ToolResult } from '../errors.ts';
import { getProvider, requireEnabled } from '../providers/index.ts';
import type { AskRequest, ProviderModule } from '../providers/types.ts';
import { cappedTextResult, withToolErrors } from './result.ts';
import type { AskArgs } from './schemas.ts';

/** What `createServer` hands the handler: the registry, a lazy config and the environment to spawn with. */
export interface AskDeps {
  registry: readonly ProviderModule[];
  /** Called on every tool call, never at startup, so a bad env value is a tool error, not a crash. */
  config: () => Config;
  env: NodeJS.ProcessEnv;
}

export type AskHandler = (args: AskArgs, ctx: ServerContext) => Promise<ToolResult>;

/**
 * The real `ask`: look the provider up, refuse one that is disabled by
 * `enabledProviders` (before the capability check, so a disabled app
 * provider is reported as disabled, not as handoff-only), refuse one that
 * has no `ask` (the app providers work by research handoff only, D019) with a
 * pointer at `research_start`, fill in the configured `defaultModel` /
 * `defaultEffort` for whatever the call left out (D028: the call's own
 * `model` / `effort` always win), run it with the MCP request's abort signal,
 * and return the capped, paged text with the provider's `meta`. The config is
 * loaded first, so a `ConfigError` wins before any process could be spawned.
 */
export function askHandler(deps: AskDeps): AskHandler {
  return withToolErrors(async (args: AskArgs, ctx: ServerContext) => {
    const cfg = deps.config();
    const provider = getProvider(args.provider, deps.registry);
    requireEnabled(cfg, provider);
    if (typeof provider.ask !== 'function') {
      throw new CapabilityNotSupported(
        `${provider.id} supports research by handoff only`,
        `call research_start with provider ${provider.id}`,
      );
    }
    // The argv modules receive the resolved values only; cliAsk echoes them as meta.model / meta.effort.
    const defaults: ProviderDefaults | undefined = cfg.providers[provider.id];
    const model = args.model ?? defaults?.defaultModel;
    const effort = args.effort ?? defaults?.defaultEffort;
    const req: AskRequest = { prompt: args.prompt };
    if (model !== undefined) req.model = model;
    if (effort !== undefined) req.effort = effort;
    const res = await provider.ask(req, { config: cfg, env: deps.env, signal: ctx.mcpReq.signal });
    return cappedTextResult({
      provider: provider.id,
      text: res.text,
      cap: cfg.outputCap,
      offset: args.offset,
      meta: res.meta,
    });
  });
}
