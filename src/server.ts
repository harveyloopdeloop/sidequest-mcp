import { McpServer } from '@modelcontextprotocol/server';
import { loadConfig, PACKAGE_NAME, PACKAGE_VERSION, type Config } from './config.ts';
import { buildProviderIds, providerIds, providers, type ProviderModule } from './providers/index.ts';
import { askHandler } from './tools/ask.ts';
import { listProvidersHandler } from './tools/list-providers.ts';
import {
  researchImportHandler,
  researchResultHandler,
  researchStartHandler,
  researchStatusHandler,
  type ResearchDeps,
} from './tools/research.ts';
import { buildInstructions, buildToolDefinitions, TOOL_NAMES, type ToolName } from './tools/schemas.ts';

/** What every tool handler factory receives; the three `*Deps` interfaces are this same shape. */
type ToolDeps = ResearchDeps;

/** The handler for one tool name; each factory only closes over `deps`, so nothing runs until a call arrives. */
function toolHandler(name: ToolName, deps: ToolDeps) {
  switch (name) {
    case 'list_providers':
      return listProvidersHandler(deps);
    case 'ask':
      return askHandler(deps);
    case 'research_start':
      return researchStartHandler(deps);
    case 'research_status':
      return researchStatusHandler(deps);
    case 'research_result':
      return researchResultHandler(deps);
    case 'research_import':
      return researchImportHandler(deps);
  }
}

/**
 * Build the sidequest-mcp server: the six tools in `TOOL_NAMES` order with
 * their schemas and annotations, the server `instructions`, and the real
 * `list_providers`, `ask` and `research_*` handlers over `registry` (the five
 * built-in providers by default; tests may inject their own).
 *
 * This function performs no I/O: no config load, no file access, no process
 * spawn. The config is read on the first tool call (`config()`), so a bad env
 * value is reported by the tool that needs it instead of killing the server;
 * the health checks run only when `list_providers` or `ask` is called, and the
 * job store is first touched by `research_start`. The integration tests
 * enforce this by asserting an empty HOME after connect, tools/list,
 * list_providers and a research_status on an unknown job.
 */
export function createServer(
  env: NodeJS.ProcessEnv = process.env,
  registry: readonly ProviderModule[] = providers,
): McpServer {
  const ids = registry === providers ? providerIds : buildProviderIds(registry);

  let cached: Config | undefined;
  // A throwing loadConfig leaves `cached` unset, so the next call reports it
  // again. The registry ids let the loader reject unknown provider ids in
  // enabledProviders, providers.<id> and SIDEQUEST_<ID>_MODEL / _EFFORT.
  const config = (): Config => (cached ??= loadConfig(env, { knownProviderIds: ids }));
  const defs = buildToolDefinitions(ids);
  const instructions = buildInstructions({
    askProviderIds: registry.filter((p) => p.auth === 'subscription-cli').map((p) => p.id),
    researchProviderIds: registry.filter((p) => p.auth === 'handoff').map((p) => p.id),
  });

  const server = new McpServer({ name: PACKAGE_NAME, version: PACKAGE_VERSION }, { instructions });
  const deps: ToolDeps = { registry, config, env };

  for (const name of TOOL_NAMES) {
    const def = defs[name];
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        annotations: def.annotations,
      },
      toolHandler(name, deps),
    );
  }

  return server;
}
