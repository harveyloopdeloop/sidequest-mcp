import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobNotFound, type ToolErrorPayload } from '../src/errors.ts';
import { cappedTextResult, okResult, withToolErrors } from '../src/tools/result.ts';
import { toolJson } from './helpers/tool-text.ts';

test('okResult wraps the payload as a single JSON text block', () => {
  const result = okResult({ ok: true, providers: [] });
  assert.equal(result.isError, undefined);
  assert.equal(result.content.length, 1);
  assert.deepEqual(toolJson(result), { ok: true, providers: [] });
});

test('cappedTextResult pages the text and merges meta and extra', () => {
  const first = toolJson(
    cappedTextResult({ provider: 'codex-cli', text: 'x'.repeat(50), cap: 20, extra: { jobId: 'j' } }),
  );
  assert.equal(first.ok, true);
  assert.equal(first.provider, 'codex-cli');
  assert.equal(first.truncated, true);
  assert.equal(first.totalChars, 50);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 20);
  assert.deepEqual(first.meta, {});
  assert.equal(first.jobId, 'j');
  assert.ok(String(first.text).startsWith('x'.repeat(20)));

  const last = toolJson(
    cappedTextResult({ provider: 'codex-cli', text: 'x'.repeat(50), cap: 20, offset: 40, meta: { model: 'm' } }),
  );
  assert.equal(last.text, 'x'.repeat(10));
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(last.meta, { model: 'm' });
});

test('withToolErrors passes a successful result and the arguments through', async () => {
  const seen: unknown[] = [];
  const handler = withToolErrors(async (args: { n: number }, ctx: { id: string }) => {
    seen.push(args, ctx);
    return okResult({ ok: true, n: args.n });
  });
  const result = await handler({ n: 1 }, { id: 'ctx' });
  assert.deepEqual(seen, [{ n: 1 }, { id: 'ctx' }]);
  assert.deepEqual(toolJson(result), { ok: true, n: 1 });
});

test('withToolErrors maps a thrown SidequestError to an isError result', async () => {
  const handler = withToolErrors<Record<string, never>, unknown>(async () => {
    throw new JobNotFound('no job j', 'call research_start first');
  });
  const result = await handler({}, undefined);
  assert.equal(result.isError, true);
  assert.deepEqual(toolJson<ToolErrorPayload>(result), {
    ok: false,
    error: 'JobNotFound',
    message: 'no job j',
    fix: 'call research_start first',
  });
});

test('withToolErrors maps an unexpected rejection to InternalError', async (t) => {
  const errorLog = t.mock.method(console, 'error', () => {});
  const handler = withToolErrors<Record<string, never>, unknown>(async () => {
    throw new TypeError('x is not a function');
  });
  const result = await handler({}, undefined);
  assert.equal(result.isError, true);
  const json = toolJson<ToolErrorPayload>(result);
  assert.equal(json.error, 'InternalError');
  assert.equal(json.message, 'x is not a function');
  assert.equal(errorLog.mock.callCount(), 1);
});

test('a bad output cap inside a wrapped handler surfaces as ConfigError, not a crash', async () => {
  const handler = withToolErrors<Record<string, never>, unknown>(async () =>
    cappedTextResult({ provider: 'codex-cli', text: 'hi', cap: 0 }),
  );
  const json = toolJson<ToolErrorPayload>(await handler({}, undefined));
  assert.equal(json.error, 'ConfigError');
  assert.equal(json.message, 'outputCap must be a positive integer');
});
