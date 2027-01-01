#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { loadConfig } from '../config.ts';
import { InvalidMessage } from '../errors.ts';
import { FRAME_SLACK_BYTES, encodeFrame, parseFrameJson, readFrame } from './framing.ts';
import { handleRequest, parseHostRequest, requestTypeOf, toHostError, type HostReply } from './messages.ts';

/**
 * The Chrome native messaging host (D031, R025): one framed request on stdin,
 * one framed reply on stdout, exit 0, nothing spawned, nothing kept. Chrome
 * starts this binary (through the wrapper `install-chrome-host` writes) for
 * every `chrome.runtime.sendNativeMessage` call with the extension origin as
 * the only argument, which is ignored. The config is loaded first, so a
 * `ConfigError` is replied before stdin is touched; the frame is bounded by
 * `importMaxBytes` plus envelope slack before any body is allocated; the
 * reply is written with a synchronous, fully flushed write on fd 1 (a
 * `process.stdout` pipe write is asynchronous on macOS and could be cut off
 * by the exit), followed by exactly one stderr line
 * `[sidequest-mcp-host] <type|unknown>: ok|<ErrorCode> in <ms> ms`. Error
 * replies exit 0 too, so the extension's callback always receives a message.
 */

const LOG_PREFIX = '[sidequest-mcp-host]';

/** Write every byte of `data` to `fd`, retrying partial writes and a non-blocking pipe's EAGAIN. */
function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (offset < data.length) {
    try {
      offset += writeSync(fd, data, offset, data.length - offset);
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EAGAIN') throw err;
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}

async function serve(): Promise<{ type: string; reply: HostReply }> {
  let type = 'unknown';
  try {
    const config = loadConfig(process.env);
    const maxBytes = config.importMaxBytes + FRAME_SLACK_BYTES;
    const frame = await readFrame(process.stdin, maxBytes);
    if (frame.kind === 'oversized') {
      throw new InvalidMessage(
        `frame of ${frame.length} bytes exceeds the ${maxBytes}-byte limit`,
        'split the report or raise importMaxBytes',
      );
    }
    if (frame.kind === 'truncated') {
      throw new InvalidMessage(
        `stdin closed after ${frame.received} bytes before a complete frame`,
        'send a 4-byte native-endian length prefix followed by that many bytes of UTF-8 JSON',
      );
    }
    const value = parseFrameJson(frame.bytes);
    type = requestTypeOf(value);
    const request = parseHostRequest(value);
    return { type, reply: handleRequest(request, { env: process.env, config }) };
  } catch (err) {
    return { type, reply: toHostError(err) };
  }
}

async function main(): Promise<void> {
  const started = performance.now();
  const { type, reply } = await serve();
  writeAllSync(1, encodeFrame(reply));
  const ms = Math.round(performance.now() - started);
  console.error(`${LOG_PREFIX} ${type}: ${reply.ok ? 'ok' : reply.error} in ${ms} ms`);
  process.exitCode = 0;
  // Nothing else holds the event loop; a stdin that is still open (no frame
  // was ever read, or the frame ended mid-chunk) must not keep it alive.
  if (!process.stdin.destroyed) process.stdin.destroy();
}

main().catch((err: unknown) => {
  // Only a failed reply write lands here: the reader has gone away, so there
  // is no one to answer and the exit code is the only signal left.
  console.error(`${LOG_PREFIX} failed to write the reply`, err);
  process.exitCode = 1;
});
