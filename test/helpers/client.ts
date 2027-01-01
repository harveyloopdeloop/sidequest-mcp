import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/** Built server entry point; `npm test` builds before running the tests. */
export const DIST_INDEX = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
/** Directory of fake `codex` / `agy` shims (status, `codex exec`, `agy -p`) used by the integration tests. */
export const SHIMS_DIR = fileURLToPath(new URL('../shims', import.meta.url));
/** A PATH with no AI CLIs on it; `/bin/sh` is what the shims need. */
export const CLEAN_PATH = '/usr/bin:/bin';
/** PATH that puts the shims in front of the clean PATH. */
export function shimPath(): string {
  return `${SHIMS_DIR}:${CLEAN_PATH}`;
}
/**
 * A PATH with no clipboard tool. `/usr/bin/pbcopy` is real on macOS and would
 * overwrite the developer's clipboard, so every research and clipboard test
 * uses this (or `clipboardShimPath()`) and never `CLEAN_PATH`. `/bin` still
 * has `sh`, `cat`, `sleep` and `ps`, which is all the shims need.
 */
export const NO_CLIPBOARD_PATH = '/bin';
/** PATH that puts the shims (including the fake `pbcopy`) in front of the clipboard-free PATH. */
export function clipboardShimPath(): string {
  return `${SHIMS_DIR}:${NO_CLIPBOARD_PATH}`;
}

export interface ConnectOptions {
  /** Extra environment for the spawned server. Overrides the defaults below. */
  env?: Record<string, string>;
}

/** Per-call options forwarded to the SDK's `callTool`: a client abort signal and a client-side timeout. */
export interface CallJsonOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface CallJsonResult {
  result: Awaited<ReturnType<Client['callTool']>>;
  text: string;
  json: unknown;
  isError: boolean;
}

export interface ConnectedClient {
  client: Client;
  tmpHome: string;
  /** Everything the server has written to stderr so far. */
  stderr: () => string;
  callJson: (name: string, args: Record<string, unknown>, options?: CallJsonOptions) => Promise<CallJsonResult>;
}

/**
 * Spawn `dist/index.js` over stdio and connect an SDK client to it.
 *
 * The client is closed in `t.after`, registered BEFORE `connect`. An unclosed
 * client keeps the test process alive forever and `node --test` then prints
 * nothing at all (found in the S01 research probe); `--test-timeout=30000` in
 * the npm script is only the safety net behind this.
 *
 * `StdioClientTransport.env` REPLACES the whole server environment, so this
 * never spreads `process.env`: HOME and XDG_STATE_HOME point at a fresh temp
 * dir, PATH is `/usr/bin:/bin` (which gives `/bin/sh` to the shims) and
 * SIDEQUEST_BIN_DIRS is empty. Pass `options.env` to override any of them.
 */
export async function connectClient(
  t: TestContext,
  options: ConnectOptions = {},
): Promise<ConnectedClient> {
  const tmp = mkdtempSync(join(tmpdir(), 'sidequest-test-'));
  const env: Record<string, string> = {
    HOME: tmp,
    XDG_STATE_HOME: tmp,
    PATH: CLEAN_PATH,
    SIDEQUEST_BIN_DIRS: '',
    ...options.env,
  };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX],
    env,
    stderr: 'pipe',
  });

  let stderrText = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderrText += chunk.toString();
  });

  const client = new Client({ name: 'sidequest-test', version: '0.0.0' });

  t.after(async () => {
    await client.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  await client.connect(transport);

  async function callJson(
    name: string,
    args: Record<string, unknown>,
    callOptions?: CallJsonOptions,
  ): Promise<CallJsonResult> {
    const result = await client.callTool({ name, arguments: args }, callOptions);
    const first = (result.content as Array<{ type: string; text?: string }> | undefined)?.[0];
    if (!first || first.type !== 'text' || typeof first.text !== 'string') {
      throw new Error(
        `${name}: expected content[0] to be a text block, got ${JSON.stringify(result.content)}`,
      );
    }
    const text = first.text;
    return { result, text, json: JSON.parse(text), isError: result.isError === true };
  }

  return { client, tmpHome: tmp, stderr: () => stderrText, callJson };
}
