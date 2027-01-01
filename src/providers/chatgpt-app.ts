import { handoffApp, handoffProvider } from './handoff.ts';
import type { ProviderModule } from './types.ts';

/** Deep Research by handoff to the ChatGPT app (`research` through the shared handoff factory, S03). */
export const chatgptApp: ProviderModule = handoffProvider(handoffApp('chatgpt-app'));
