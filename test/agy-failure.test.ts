import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExitOutcome } from '../src/providers/cli-ask.ts';
import { agyFailure } from '../src/providers/gemini-cli.ts';

/** How `agyFailure` names what agy prints about a failed run; the two end-to-end cases are in ask.stdio.test.ts. */

function outcome(over: Partial<ExitOutcome>): ExitOutcome {
  return { kind: 'exit', code: 3, signal: null, stdout: '', stderrTail: '', durationMs: 12_300, ...over };
}

function agyError(fields: Record<string, unknown>): string {
  return `error: something\nAGY_ERROR: ${JSON.stringify(fields)}\n`;
}

const CASES: ReadonlyArray<{ name: string; run: Partial<ExitOutcome>; code: string | undefined; says?: string }> = [
  {
    name: 'retryable: true without a deadline is temporary',
    run: { stderrTail: agyError({ short_error: 'model overloaded', status: 'UNAVAILABLE', retryable: true }) },
    code: 'ProviderTemporaryError',
    says: 'model overloaded (status UNAVAILABLE)',
  },
  {
    name: 'a plain stderr deadline before the turn starts is temporary',
    run: { code: 1, stderrTail: 'Error: failed to get load code assist response: context deadline exceeded\n' },
    code: 'ProviderTemporaryError',
    says: 'load code assist response: context deadline exceeded',
  },
  {
    name: 'an exit-0 envelope with a deadline error is temporary',
    run: { code: 0, stdout: '{"status":"ERROR","response":"","error":"context deadline exceeded"}' },
    code: 'ProviderTemporaryError',
  },
  {
    name: 'a reported error wins over an unrelated deadline warning on stderr',
    run: {
      stderrTail: `warning: context deadline exceeded\n${agyError({ short_error: 'invalid model', status: 'INVALID_ARGUMENT', retryable: false })}`,
    },
    code: 'ProviderOutputError',
    says: 'invalid model (status INVALID_ARGUMENT)',
  },
  {
    name: 'print_timeout in the envelope alone is the time limit',
    run: { stdout: '{"error":"print timeout after 4s","finished_reason":"print_timeout"}' },
    code: 'ProviderTimeout',
  },
  {
    name: 'an unparseable AGY_ERROR line falls back to the envelope',
    run: { stdout: '{"error":"boom"}', stderrTail: 'AGY_ERROR: {"short_err' },
    code: 'ProviderOutputError',
    says: 'boom',
  },
  { name: 'nothing reported is left to the generic exit-code error', run: { code: 1, stderrTail: 'not signed in\n' }, code: undefined },
];

for (const c of CASES) {
  test(`agyFailure: ${c.name}`, () => {
    const err = agyFailure(outcome(c.run), 'generic fix');
    assert.equal(err?.code, c.code, err?.message);
    if (c.says !== undefined) assert.ok(err?.message.includes(c.says), err?.message);
    if (err !== undefined) assert.ok(err.message.includes('after 12 s'), err.message);
  });
}

test('agyFailure redacts account names in the quoted error', () => {
  const err = agyFailure(outcome({ stderrTail: agyError({ short_error: 'denied for shim@example.com', retryable: false }) }), 'f');
  assert.ok(err && !err.message.includes('@'), err?.message);
});
