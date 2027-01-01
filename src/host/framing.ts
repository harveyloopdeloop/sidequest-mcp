import { endianness } from 'node:os';
import { InvalidMessage } from '../errors.ts';

/**
 * Chrome native messaging framing (D031): every message is a 32-bit
 * native-endian length prefix followed by that many bytes of UTF-8 JSON. This
 * module is pure (no process access, no stdout) so the host entry point and
 * the tests share one encoder and one bounded reader. The reader never
 * allocates a body the prefix already declares too large, and it stops
 * consuming the stream as soon as one frame is complete, so a host that
 * serves exactly one request per process reads exactly one frame.
 */

/** Size of the length prefix in bytes. */
export const FRAME_PREFIX_BYTES = 4;

/**
 * Envelope slack added to `importMaxBytes` for the largest frame the host
 * accepts: the JSON quoting of a report text (escapes for quotes, newlines
 * and control characters) and the other request fields. A report that passes
 * `validateImport` fits comfortably; a frame over the sum is refused by its
 * prefix alone.
 */
export const FRAME_SLACK_BYTES = 1024 * 1024;

const LITTLE_ENDIAN = endianness() === 'LE';
const FRAME_FIX = 'send a UTF-8 JSON object with a "type" field';

export type FrameResult =
  /** One complete frame body (the bytes after the prefix, exactly `length` of them). */
  | { kind: 'frame'; bytes: Buffer }
  /** The prefix declared a body over the limit; nothing past the prefix was consumed. */
  | { kind: 'oversized'; length: number }
  /** The stream ended after `received` bytes, before prefix plus body were complete. */
  | { kind: 'truncated'; received: number };

/** Write a length prefix in the host's native byte order. */
export function encodePrefix(length: number): Buffer {
  const prefix = Buffer.alloc(FRAME_PREFIX_BYTES);
  if (LITTLE_ENDIAN) prefix.writeUInt32LE(length, 0);
  else prefix.writeUInt32BE(length, 0);
  return prefix;
}

/** Read a native-endian length prefix from the first four bytes of `head`. */
export function decodePrefix(head: Buffer): number {
  return LITTLE_ENDIAN ? head.readUInt32LE(0) : head.readUInt32BE(0);
}

/** `value` as one frame: the native-endian length prefix followed by its UTF-8 JSON. */
export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  return Buffer.concat([encodePrefix(body.length), body]);
}

function toBuffer(chunk: string | Buffer | Uint8Array): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Read one frame from `stream`, asynchronously (never `readSync(0)`, which
 * fails with EAGAIN on a non-blocking pipe). Chunks are collected until four
 * bytes give the length; a length over `maxBytes` returns `oversized` at once
 * (the body is neither read nor allocated), otherwise chunks are collected
 * until the body is complete and `frame` returns exactly the body bytes.
 * Returning from inside the `for await` closes the iterator, which stops the
 * stream, so nothing after the first frame is consumed. An end of stream
 * before that is `truncated`.
 */
export async function readFrame(stream: NodeJS.ReadableStream, maxBytes: number): Promise<FrameResult> {
  const chunks: Buffer[] = [];
  let received = 0;
  let length: number | undefined;

  for await (const raw of stream) {
    const chunk = toBuffer(raw as string | Buffer | Uint8Array);
    if (chunk.length === 0) continue;
    chunks.push(chunk);
    received += chunk.length;

    if (length === undefined) {
      if (received < FRAME_PREFIX_BYTES) continue;
      const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      length = decodePrefix(head);
      if (length > maxBytes) return { kind: 'oversized', length };
    }
    if (received >= FRAME_PREFIX_BYTES + length) {
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      return { kind: 'frame', bytes: all.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + length) };
    }
  }
  return { kind: 'truncated', received };
}

/**
 * Decode a frame body as strict UTF-8 and parse it as JSON. Invalid UTF-8 and
 * invalid JSON are both `InvalidMessage` with the fix naming the expected
 * shape; the caller validates the parsed value against the request schema.
 */
export function parseFrameJson(bytes: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidMessage(`frame of ${bytes.length} bytes is not valid UTF-8`, FRAME_FIX);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new InvalidMessage(`frame is not valid JSON: ${reason}`, FRAME_FIX);
  }
}
