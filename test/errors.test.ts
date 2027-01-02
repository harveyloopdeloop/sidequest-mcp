import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CapabilityNotSupported,
  ConfigError,
  ImportRejected,
  InvalidMessage,
  JobNotFound,
  NotImplemented,
  ProviderNotAvailable,
  ProviderOutputError,
  ProviderTemporaryError,
  ProviderTimeout,
  SidequestError,
  toToolError,
  type ErrorCode,
  type ToolErrorPayload,
} from '../src/errors.ts';
import { toolJson, toolText } from './helpers/tool-text.ts';

const CLASSES: ReadonlyArray<[new (message: string, fix: string) => SidequestError, ErrorCode]> = [
  [ProviderNotAvailable, 'ProviderNotAvailable'],
  [ProviderTimeout, 'ProviderTimeout'],
  [ProviderTemporaryError, 'ProviderTemporaryError'],
  [ProviderOutputError, 'ProviderOutputError'],
  [CapabilityNotSupported, 'CapabilityNotSupported'],
  [JobNotFound, 'JobNotFound'],
  [ImportRejected, 'ImportRejected'],
  [ConfigError, 'ConfigError'],
  [NotImplemented, 'NotImplemented'],
  [InvalidMessage, 'InvalidMessage'],
];

test('every error class is a SidequestError with the right code, fix and name', () => {
  for (const [Cls, code] of CLASSES) {
    const err = new Cls('msg', 'fix it');
    assert.ok(err instanceof SidequestError, `${code} extends SidequestError`);
    assert.ok(err instanceof Error, `${code} extends Error`);
    assert.equal(err.code, code);
    assert.equal(err.fix, 'fix it');
    assert.equal(err.message, 'msg');
    assert.equal(err.name, code);
  }
  const base = new SidequestError('m', 'InternalError', 'f');
  assert.equal(base.name, 'SidequestError');
  assert.equal(base.code, 'InternalError');
});

test('toToolError reports a SidequestError with its code, message and fix', () => {
  const result = toToolError(new ProviderNotAvailable('m', 'f'));
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.deepEqual(toolJson<ToolErrorPayload>(result), {
    ok: false,
    error: 'ProviderNotAvailable',
    message: 'm',
    fix: 'f',
  });
});

test('toToolError maps an unexpected Error to InternalError and keeps the stack on stderr', (t) => {
  const errorLog = t.mock.method(console, 'error', () => {});
  const result = toToolError(new Error('boom'));
  assert.equal(result.isError, true);

  const text = toolText(result);
  const json = JSON.parse(text) as ToolErrorPayload;
  assert.equal(json.ok, false);
  assert.equal(json.error, 'InternalError');
  assert.equal(json.message, 'boom');
  assert.equal(json.fix, 'unexpected server error; check the server stderr log and report it');
  assert.ok(!text.includes('    at '), 'no stack frame in the tool text');
  assert.ok(!text.includes('errors.test'), 'no file path in the tool text');

  assert.equal(errorLog.mock.callCount(), 1);
  const [label, logged] = errorLog.mock.calls[0].arguments as [string, unknown];
  assert.equal(label, '[sidequest-mcp] internal error');
  assert.ok(logged instanceof Error && logged.message === 'boom');
});

test('toToolError stringifies a non-Error throw', (t) => {
  t.mock.method(console, 'error', () => {});
  const json = toolJson<ToolErrorPayload>(toToolError('str'));
  assert.equal(json.error, 'InternalError');
  assert.equal(json.message, 'str');
});

test('toToolError never includes the stack of a SidequestError either', () => {
  const text = toolText(toToolError(new ConfigError('bad', 'fix')));
  assert.ok(!text.includes('    at '));
  assert.ok(!text.includes('stack'));
});
