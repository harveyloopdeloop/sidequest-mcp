import { ConfigError } from './errors.ts';

export interface CapOptions {
  /** Maximum number of characters to return per call; integer >= 1. */
  max: number;
  /** Where to start; a missing, negative or non-integer value means 0. */
  offset?: number;
}

export interface Capped {
  /** The window, plus a one-line truncation notice when more remains. */
  text: string;
  truncated: boolean;
  totalChars: number;
  /** The offset that was actually used (after normalisation). */
  offset: number;
  /** Pass this back as `offset` to read the next window; `null` when done. */
  nextOffset: number | null;
}

/**
 * Cap a provider answer or report to `max` characters starting at `offset`.
 *
 * Indices are JS string indices (UTF-16 code units), the same unit `offset`
 * and `nextOffset` are expressed in, so a caller can always resume exactly
 * where the previous window ended (a surrogate pair may be split at the
 * boundary; the resumed window starts with the other half). When the window
 * is truncated, `text` is the window followed by a newline and the notice
 * `[truncated: showing characters A–B of N; call again with offset=B to
 * continue]`, so `text` may exceed `max` by the length of that notice.
 */
export function capOutput(text: string, opts: CapOptions): Capped {
  const max = opts.max;
  if (!Number.isInteger(max) || max < 1) {
    throw new ConfigError(
      'outputCap must be a positive integer',
      'set outputCap (SIDEQUEST_OUTPUT_CAP) to a positive integer',
    );
  }

  const totalChars = text.length;
  if (totalChars === 0) {
    return { text: '', truncated: false, totalChars: 0, offset: 0, nextOffset: null };
  }

  const rawOffset = opts.offset;
  const offset = typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  // offset >= totalChars yields an empty slice, truncated false and nextOffset null.
  const slice = text.slice(offset, offset + max);
  const end = offset + slice.length;
  const truncated = end < totalChars;
  const nextOffset = truncated ? end : null;

  const out = truncated
    ? `${slice}\n[truncated: showing characters ${offset}–${end} of ${totalChars}; call again with offset=${nextOffset} to continue]`
    : slice;

  return { text: out, truncated, totalChars, offset, nextOffset };
}
