import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError } from '../src/errors.ts';
import { capOutput } from '../src/output-cap.ts';

const BIG = 'x'.repeat(61234);

test('a long input is cut at max and ends with the truncation notice', () => {
  const r = capOutput(BIG, { max: 20000 });
  assert.ok(
    r.text.endsWith(
      '[truncated: showing characters 0–20000 of 61234; call again with offset=20000 to continue]',
    ),
    `unexpected tail: ${r.text.slice(-120)}`,
  );
  assert.ok(r.text.startsWith(`${'x'.repeat(20000)}\n[truncated`));
  assert.equal(r.truncated, true);
  assert.equal(r.nextOffset, 20000);
  assert.equal(r.totalChars, 61234);
  assert.equal(r.offset, 0);
});

test('the last window is returned without a notice', () => {
  const r = capOutput(BIG, { max: 20000, offset: 60000 });
  assert.equal(r.text, 'x'.repeat(1234));
  assert.equal(r.text.length, 1234);
  assert.equal(r.truncated, false);
  assert.equal(r.nextOffset, null);
  assert.equal(r.totalChars, 61234);
  assert.equal(r.offset, 60000);
});

test('an offset past the end yields an empty window', () => {
  const r = capOutput(BIG, { max: 20000, offset: 70000 });
  assert.equal(r.text, '');
  assert.equal(r.truncated, false);
  assert.equal(r.nextOffset, null);
  assert.equal(r.totalChars, 61234);
});

test('a short input is returned unchanged', () => {
  const r = capOutput('hello', { max: 20000 });
  assert.deepEqual(r, { text: 'hello', truncated: false, totalChars: 5, offset: 0, nextOffset: null });
});

test('an input of exactly max characters is not truncated', () => {
  const r = capOutput('abcde', { max: 5 });
  assert.equal(r.text, 'abcde');
  assert.equal(r.truncated, false);
  assert.equal(r.nextOffset, null);
});

test('empty input has the documented shape', () => {
  assert.deepEqual(capOutput('', { max: 20000 }), {
    text: '',
    truncated: false,
    totalChars: 0,
    offset: 0,
    nextOffset: null,
  });
  assert.deepEqual(capOutput('', { max: 20000, offset: 5 }), {
    text: '',
    truncated: false,
    totalChars: 0,
    offset: 0,
    nextOffset: null,
  });
});

test('max must be a positive integer', () => {
  for (const max of [0, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => capOutput('abc', { max }),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.message === 'outputCap must be a positive integer' &&
        e.fix === 'set outputCap (SIDEQUEST_OUTPUT_CAP) to a positive integer',
      `max=${max} must throw ConfigError`,
    );
  }
});

test('a negative or non-integer offset is treated as 0', () => {
  const neg = capOutput(BIG, { max: 10, offset: -5 });
  assert.equal(neg.offset, 0);
  assert.ok(neg.text.startsWith('x'.repeat(10)));
  assert.equal(neg.nextOffset, 10);

  const frac = capOutput(BIG, { max: 10, offset: 2.5 });
  assert.equal(frac.offset, 0);
  assert.equal(frac.nextOffset, 10);
});

test('following nextOffset reassembles the whole input', () => {
  const input = Array.from({ length: 2345 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
  let offset: number | null = 0;
  let out = '';
  let calls = 0;
  while (offset !== null) {
    const r = capOutput(input, { max: 1000, offset });
    const body = r.truncated ? r.text.slice(0, r.text.indexOf('\n[truncated')) : r.text;
    out += body;
    offset = r.nextOffset;
    calls += 1;
  }
  assert.equal(out, input);
  assert.equal(calls, 3);
});
