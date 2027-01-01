import { handoffApp, handoffProvider } from './handoff.ts';
import type { ProviderModule } from './types.ts';

/** Research by handoff to the Claude app (`research` through the shared handoff factory, S03). */
export const claudeApp: ProviderModule = handoffProvider(handoffApp('claude-app'));
