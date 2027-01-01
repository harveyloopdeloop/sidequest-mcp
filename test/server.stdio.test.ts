import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { providerIds } from '../src/providers/index.ts';
import { TOOL_NAMES, type ToolAnnotations, type ToolName } from '../src/tools/schemas.ts';
import { NO_CLIPBOARD_PATH, SHIMS_DIR, connectClient, shimPath, type ConnectedClient } from './helpers/client.ts';

/**
 * End-to-end over stdio through the official SDK client. Every test connects
 * its own server process (`connectClient`), so the per-binary health cache
 * never crosses tests and nothing leaks between environments.
 */

/** The T02 annotation table; a change here is a change every client sees. */
const EXPECTED_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  ask: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
  research_start: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
  research_status: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  research_result: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  research_import: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
  list_providers: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
};

const CODEX_NOT_FOUND = /^codex not found on PATH; install with `brew install --cask codex`, then run `codex login`$/;
const AGY_NOT_FOUND = /^agy not found on PATH; install with `brew install --cask antigravity-cli`, then run `agy login`$/;
const APP_IDS = ['chatgpt-app', 'gemini-app', 'claude-app'] as const;
const CLI_BINS = [
  ['codex-cli', 'codex'],
  ['gemini-cli', 'agy'],
] as const;
const EMAIL = 'shim@example.com';

interface JsonSchemaLike {
  type?: string;
  properties?: Record<string, { enum?: unknown }>;
  required?: string[];
}

interface ProviderRow {
  id: string;
  displayName: string;
  auth: string;
  capabilities: unknown[];
  enabled: boolean;
  ok: boolean;
  line: string;
  resolvedPath?: string;
}

interface ListProvidersJson {
  ok: boolean;
  config: { path: string | null; loaded: boolean };
  providers: ProviderRow[];
}

interface ErrorJson {
  ok: false;
  error: string;
  message: string;
  fix: string;
}

function row(json: ListProvidersJson, id: string): ProviderRow {
  const found = json.providers.find((p) => p.id === id);
  assert.ok(found, `${id} missing from ${JSON.stringify(json)}`);
  return found;
}

/** Call list_providers and check the envelope: ok, no isError, ids in registry order. */
async function listProviders(c: ConnectedClient): Promise<{ text: string; json: ListProvidersJson }> {
  const res = await c.callJson('list_providers', {});
  assert.equal(res.isError, false, res.text);
  const json = res.json as ListProvidersJson;
  assert.equal(json.ok, true);
  assert.deepEqual(
    json.providers.map((p) => p.id),
    [...providerIds],
  );
  return { text: res.text, json };
}

/** A scratch path for the shim log, removed with the test. */
function shimLogPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-shimlog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'shim.log');
}

function logLines(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .sort();
}

/** stderr arrives on its own pipe, so poll briefly instead of assuming ordering with stdout. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) assert.fail(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('tools/list: exactly the six tools, each with title, bounded description, object schema and the planned annotations', async (t) => {
  const { client } = await connectClient(t);

  assert.equal(client.getServerVersion()?.name, 'sidequest-mcp');
  const instructions = client.getInstructions();
  assert.ok(instructions, 'instructions must be set');
  for (const name of TOOL_NAMES) {
    assert.ok(instructions.includes(name), `instructions must name ${name}`);
  }

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...TOOL_NAMES].sort(),
  );
  for (const tool of tools) {
    const name = tool.name as ToolName;
    assert.ok(tool.title, `${name} needs a title`);
    assert.ok(tool.description, `${name} needs a description`);
    assert.ok(tool.description.length < 4096, `${name} description must stay under 4096 chars`);
    assert.equal(tool.inputSchema.type, 'object', `${name} inputSchema must be an object`);
    assert.deepEqual(tool.annotations, EXPECTED_ANNOTATIONS[name], `${name} annotations`);
  }

  const schemaOf = (name: ToolName): JsonSchemaLike => {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} must be listed`);
    return tool.inputSchema as unknown as JsonSchemaLike;
  };
  const ask = schemaOf('ask');
  assert.deepEqual(ask.properties?.provider?.enum, [...providerIds]);
  assert.deepEqual(ask.required, ['provider', 'prompt']);
  assert.deepEqual(schemaOf('research_import').required, ['jobId']);
  assert.deepEqual(schemaOf('research_status').required, ['jobId']);
});

test('list_providers on a PATH without CLIs: not-found lines with install and login commands, apps ready (handoff)', async (t) => {
  const c = await connectClient(t);
  const { text, json } = await listProviders(c);

  const codex = row(json, 'codex-cli');
  assert.equal(codex.ok, false);
  assert.equal(codex.auth, 'subscription-cli');
  assert.equal('resolvedPath' in codex, false, 'no resolvedPath when the binary is missing');
  assert.match(codex.line, CODEX_NOT_FOUND);

  const agy = row(json, 'gemini-cli');
  assert.equal(agy.ok, false);
  assert.equal(agy.auth, 'subscription-cli');
  assert.equal('resolvedPath' in agy, false);
  assert.match(agy.line, AGY_NOT_FOUND);

  for (const id of APP_IDS) {
    const app = row(json, id);
    assert.equal(app.ok, true, id);
    assert.equal(app.line, 'ready (handoff)', id);
    assert.equal(app.auth, 'handoff', id);
    assert.equal('resolvedPath' in app, false, id);
  }

  for (const p of json.providers) {
    // The CLI providers have 'ask' (even when not installed); the apps have 'research' (by handoff).
    assert.deepEqual(p.capabilities, p.auth === 'subscription-cli' ? ['ask'] : ['research'], `${p.id} capabilities`);
    assert.equal(typeof p.displayName, 'string');
    assert.ok(p.displayName.length > 0, `${p.id} needs a displayName`);
    // S04: without enabledProviders every provider is enabled, and no config file was read.
    assert.equal(p.enabled, true, `${p.id} enabled`);
  }
  assert.equal(json.config.loaded, false, 'no config file exists under the temp HOME');
  assert.ok(!text.includes('@'), 'no account details on a clean machine either');
});

test('list_providers with the status shims: both CLIs ready, resolvedPath inside SHIMS_DIR, only the status argv spawned, no email in the result', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, { env: { PATH: shimPath(), SHIM_MODE: 'ok', SHIM_LOG: log } });
  const { text, json } = await listProviders(c);

  for (const [id, bin] of CLI_BINS) {
    const cli = row(json, id);
    assert.equal(cli.ok, true, id);
    assert.equal(cli.line, 'ready', id);
    assert.ok(cli.resolvedPath?.startsWith(SHIMS_DIR), `${id} resolvedPath must be inside the shims dir, got ${cli.resolvedPath}`);
    assert.equal(cli.resolvedPath, join(SHIMS_DIR, bin));
  }
  for (const id of APP_IDS) assert.equal(row(json, id).line, 'ready (handoff)');

  // The agy shim prints the account email and the codex shim a login banner; neither may reach the client.
  assert.ok(!text.includes(EMAIL), text);
  assert.ok(!text.includes('@'), text);
  assert.ok(!text.includes('Logged in'), text);

  // Exactly one status spawn per CLI, and nothing but the status argv (shim log is sorted).
  assert.deepEqual(logLines(log), ['agy login --status', 'codex login status']);

  // A second call inside the health cache window answers from cache: still two spawns in total.
  const again = await listProviders(c);
  assert.deepEqual(again.json, json);
  assert.deepEqual(logLines(log), ['agy login --status', 'codex login status']);
});

test('list_providers with SHIM_MODE=not-logged-in: exact login lines, ok false, resolvedPath kept', async (t) => {
  const c = await connectClient(t, { env: { PATH: shimPath(), SHIM_MODE: 'not-logged-in' } });
  const { text, json } = await listProviders(c);

  const codex = row(json, 'codex-cli');
  assert.equal(codex.ok, false);
  assert.equal(codex.line, 'not logged in; run `codex login`');
  assert.equal(codex.resolvedPath, join(SHIMS_DIR, 'codex'));

  const agy = row(json, 'gemini-cli');
  assert.equal(agy.ok, false);
  assert.equal(agy.line, 'not logged in; run `agy login`');
  assert.equal(agy.resolvedPath, join(SHIMS_DIR, 'agy'));

  assert.ok(!text.includes('@'), text);
  assert.ok(!text.includes('not signed in'), 'the CLI stderr text must not be echoed');
});

test('list_providers with SHIM_MODE=timeout: a hung status check is killed and reported as timed out', async (t) => {
  const c = await connectClient(t, {
    env: { PATH: shimPath(), SHIM_MODE: 'timeout', SIDEQUEST_HEALTH_TIMEOUT_MS: '300' },
  });
  const started = performance.now();
  const { json } = await listProviders(c);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `list_providers must settle well under the 5 s default, took ${Math.round(elapsed)} ms`);

  const codex = row(json, 'codex-cli');
  assert.equal(codex.ok, false);
  assert.equal(codex.line, 'status check timed out after 300 ms; run `codex login status` yourself');
  assert.equal(codex.resolvedPath, join(SHIMS_DIR, 'codex'));

  const agy = row(json, 'gemini-cli');
  assert.equal(agy.ok, false);
  assert.equal(agy.line, 'status check timed out after 300 ms; run `agy login --status` yourself');
  assert.equal(agy.resolvedPath, join(SHIMS_DIR, 'agy'));
});

test('SIDEQUEST_CODEX_BIN wins over a PATH without CLIs; gemini-cli stays not found', async (t) => {
  const c = await connectClient(t, { env: { SIDEQUEST_CODEX_BIN: join(SHIMS_DIR, 'codex') } });
  const { json } = await listProviders(c);

  const codex = row(json, 'codex-cli');
  assert.equal(codex.ok, true);
  assert.equal(codex.line, 'ready');
  assert.equal(codex.resolvedPath, join(SHIMS_DIR, 'codex'));

  const agy = row(json, 'gemini-cli');
  assert.equal(agy.ok, false);
  assert.match(agy.line, AGY_NOT_FOUND);
  assert.equal('resolvedPath' in agy, false);
});

test('a bad SIDEQUEST_OUTPUT_CAP does not stop the server: six tools listed, list_providers answers ConfigError naming the key before spawning anything', async (t) => {
  const log = shimLogPath(t);
  const c = await connectClient(t, {
    env: { PATH: shimPath(), SHIM_MODE: 'ok', SHIM_LOG: log, SIDEQUEST_OUTPUT_CAP: 'abc' },
  });

  const { tools } = await c.client.listTools();
  assert.equal(tools.length, 6);

  const res = await c.callJson('list_providers', {});
  assert.equal(res.isError, true, res.text);
  const err = res.json as ErrorJson;
  assert.equal(err.ok, false);
  assert.equal(err.error, 'ConfigError');
  assert.ok(err.message.includes('SIDEQUEST_OUTPUT_CAP'), err.message);
  assert.ok(err.message.includes('abc'), err.message);
  assert.ok(err.fix.includes('SIDEQUEST_OUTPUT_CAP'), err.fix);

  // The config is read before any health check, so no shim ran.
  assert.equal(existsSync(log), false, 'no status process may be spawned when the config is invalid');

  // The error is per call, not fatal: the server still answers.
  const second = await c.callJson('list_providers', {});
  assert.equal(second.isError, true);
  assert.equal((second.json as ErrorJson).error, 'ConfigError');
});

test('no tool answers NotImplemented: every tool with valid arguments returns a non-NotImplemented result', async (t) => {
  // PATH without /usr/bin: research_start is real now and would otherwise reach the developer's pbcopy.
  const c = await connectClient(t, { env: { PATH: NO_CLIPBOARD_PATH } });
  const calls: ReadonlyArray<[ToolName, Record<string, unknown>, 'ok' | string]> = [
    ['list_providers', {}, 'ok'],
    ['ask', { provider: 'codex-cli', prompt: 'hi' }, 'ProviderNotAvailable'],
    ['research_start', { provider: 'chatgpt-app', brief: 'b' }, 'ok'],
    ['research_status', { jobId: 'j_0000000000000000' }, 'JobNotFound'],
    ['research_result', { jobId: 'j_0000000000000000' }, 'JobNotFound'],
    ['research_import', { jobId: 'j_0000000000000000', text: 't' }, 'JobNotFound'],
  ];
  for (const [name, args, expected] of calls) {
    const res = await c.callJson(name, args);
    const json = res.json as { ok: boolean; error?: string };
    assert.notEqual(json.error, 'NotImplemented', `${name} must be implemented: ${res.text}`);
    if (expected === 'ok') {
      assert.equal(res.isError, false, `${name}: ${res.text}`);
      assert.equal(json.ok, true, name);
    } else {
      assert.equal(res.isError, true, `${name}: ${res.text}`);
      assert.equal(json.error, expected, `${name}: ${res.text}`);
    }
  }
});

test('invalid arguments are rejected before the handler runs; an unknown tool is a -32602 protocol error', async (t) => {
  const { client } = await connectClient(t);

  const invalid = await client.callTool({ name: 'ask', arguments: { provider: 'nope', prompt: 'hi' } });
  assert.equal(invalid.isError, true);
  const first = (invalid.content as Array<{ type: string; text?: string }>)[0];
  assert.equal(first?.type, 'text');
  assert.ok(first?.text?.includes('Invalid arguments'), first?.text);
  assert.ok(first?.text?.includes('ask'), first?.text);
  assert.ok(!first?.text?.includes('ProviderNotAvailable'), 'the handler must not have run');

  const missing = await client.callTool({ name: 'research_status', arguments: {} });
  assert.equal(missing.isError, true);
  const missingText = (missing.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  assert.ok(missingText.includes('Invalid arguments'), missingText);

  await assert.rejects(
    client.callTool({ name: 'nope', arguments: {} }),
    (e: unknown) => (e as { code?: number }).code === -32602,
  );
});

test('startup side effects: connect, tools/list and list_providers write nothing under HOME / XDG_STATE_HOME', async (t) => {
  const c = await connectClient(t);
  await c.client.listTools();
  await listProviders(c);
  assert.deepEqual(readdirSync(c.tmpHome), []);
});

test('stderr carries the health log lines and never the account email the agy shim prints', async (t) => {
  const c = await connectClient(t, { env: { PATH: shimPath(), SHIM_MODE: 'ok' } });
  await listProviders(c);
  await waitFor(() => /\[sidequest-mcp\] health agy: ready/.test(c.stderr()), 'the agy health log line');

  const err = c.stderr();
  assert.match(err, /\[sidequest-mcp\] health codex: ready/);
  assert.match(err, /\[sidequest-mcp\] health agy: ready/);
  assert.ok(!err.includes(EMAIL), err);
  assert.ok(!err.includes('@example.com'), err);
  assert.ok(!err.includes('Signed in as'), 'the CLI stdout must not be echoed to the log either');
});
