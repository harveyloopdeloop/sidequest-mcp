import { toToolError, type ToolResult } from '../errors.ts';
import { capOutput } from '../output-cap.ts';

/** A successful tool result: the payload as a single JSON text block. */
export function okResult(payload: { ok: true } & Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export interface CappedTextInput {
  provider: string;
  text: string;
  /** Output cap in characters (Config.outputCap). */
  cap: number;
  offset?: number;
  /** Provider-specific details (model, timings, ...); defaults to {}. */
  meta?: Record<string, unknown>;
  /** Extra top-level fields merged into the payload (e.g. jobId, status). */
  extra?: Record<string, unknown>;
}

/**
 * Cap provider text and wrap it as a successful result with the paging fields
 * (`truncated`, `totalChars`, `offset`, `nextOffset`). Only for text that is
 * stored and can be read again at another offset: `research_result` uses it,
 * `ask` does not (D069).
 */
export function cappedTextResult(input: CappedTextInput): ToolResult {
  const capped = capOutput(input.text, { max: input.cap, offset: input.offset });
  return okResult({
    ok: true,
    provider: input.provider,
    text: capped.text,
    truncated: capped.truncated,
    totalChars: capped.totalChars,
    offset: capped.offset,
    nextOffset: capped.nextOffset,
    meta: input.meta ?? {},
    ...input.extra,
  });
}

/**
 * Wrap a tool handler so that anything it throws (or rejects with) is mapped
 * through `toToolError` into an `isError` result instead of surfacing as a
 * protocol error. This keeps `toToolError` the single place error text is
 * produced.
 */
export function withToolErrors<Args, Ctx>(
  handler: (args: Args, ctx: Ctx) => Promise<ToolResult>,
): (args: Args, ctx: Ctx) => Promise<ToolResult> {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (err) {
      return toToolError(err);
    }
  };
}
