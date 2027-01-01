import { handoffApp, handoffProvider } from './handoff.ts';
import type { ProviderModule } from './types.ts';

/** Deep Research by handoff to the Gemini app (`research` through the shared handoff factory, S03). */
export const geminiApp: ProviderModule = handoffProvider(handoffApp('gemini-app'));
