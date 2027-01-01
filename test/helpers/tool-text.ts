import type { ToolResult } from '../../src/errors.ts';

/** The text of a tool result's first content block; throws if it is not a text block. */
export function toolText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text') {
    throw new Error(`expected content[0] to be a text block, got ${JSON.stringify(result.content)}`);
  }
  return first.text;
}

/** Parsed JSON body of a tool result's text block. */
export function toolJson<T = Record<string, unknown>>(result: ToolResult): T {
  return JSON.parse(toolText(result)) as T;
}
