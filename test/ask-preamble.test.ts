import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASK_PREAMBLE, ASK_QUESTION_LABEL, withPreamble } from '../src/providers/ask-preamble.ts';
import { FORBIDDEN_FLAGS } from './helpers/forbidden-flags.ts';

/**
 * The server-side preamble (D047): pure string tests. That the shared runner
 * really sends it, and that `meta.command` never carries it, is proven end to
 * end in test/ask.stdio.test.ts and test/config.stdio.test.ts against the
 * shims; the live behaviour it fixes (agy denying its command tool and
 * returning an empty response, codex looping on rejected shell commands) was
 * observed on 2026-12-28 and is recorded in the module's comment.
 */

/** The same prompt shapes as test/argv.test.ts: flag-like, stdin-like, whitespace, newlines, slash commands, unicode, the schema maximum. */
const PROMPTS: readonly string[] = [
  'q',
  'What is new?',
  '-',
  ' - ',
  '--',
  '-p',
  '--mode',
  '--model x',
  '-x leading dash, spaces\nand a newline\n',
  '/help looks like a slash command',
  'unicode: 中文 and émoji 🎉',
  'x'.repeat(32000),
];

test('the preamble is one line of plain English: starts with a letter, ends with a period, no line break, no tab, bounded', () => {
  assert.match(ASK_PREAMBLE, /^[A-Z]/);
  assert.ok(ASK_PREAMBLE.endsWith('.'), ASK_PREAMBLE);
  assert.doesNotMatch(ASK_PREAMBLE, /[\r\n\t]/, 'the shims log one $* line per call; a line break would split it');
  assert.ok(ASK_PREAMBLE.length >= 200 && ASK_PREAMBLE.length <= 1000, `length ${ASK_PREAMBLE.length}`);
  assert.equal(ASK_PREAMBLE, ASK_PREAMBLE.trim());
  assert.equal(ASK_QUESTION_LABEL, 'Question:');
});

test('the preamble states the constraints the model must know: headless, no shell, requests refused, web search only, say so if it cannot', () => {
  for (const needle of ['non-interactive', 'headless', 'no shell', 'no file system', 'refused', 'automatically', 'web search', 'cite the source URLs', 'say so']) {
    assert.ok(ASK_PREAMBLE.includes(needle), `the preamble must say ${JSON.stringify(needle)}`);
  }
});

test('withPreamble is preamble, space, label, space, then the caller text unchanged, for every prompt shape', () => {
  for (const prompt of PROMPTS) {
    const sent = withPreamble(prompt);
    const label = JSON.stringify(prompt.slice(0, 20));
    assert.equal(sent, `${ASK_PREAMBLE} ${ASK_QUESTION_LABEL} ${prompt}`, label);
    assert.ok(sent.startsWith(`${ASK_PREAMBLE} `), label);
    assert.ok(sent.endsWith(` ${ASK_QUESTION_LABEL} ${prompt}`), label);
    assert.equal(sent.length, ASK_PREAMBLE.length + ASK_QUESTION_LABEL.length + 2 + prompt.length, label);
    assert.equal(sent.slice(sent.lastIndexOf(` ${ASK_QUESTION_LABEL} `) + ASK_QUESTION_LABEL.length + 2), prompt, `the text after the last label is the prompt: ${label}`);
  }
});

test('the sent element never starts with a dash or a slash, and a bare - is no longer the stdin marker', () => {
  for (const prompt of PROMPTS) {
    assert.match(withPreamble(prompt), /^[A-Za-z]/, JSON.stringify(prompt.slice(0, 20)));
  }
  assert.notEqual(withPreamble('-').trim(), '-');
  assert.notEqual(withPreamble(' - ').trim(), '-');
});

test('the preamble contains no forbidden flag, no flag-like token and no @', () => {
  for (const flag of FORBIDDEN_FLAGS) {
    assert.equal(ASK_PREAMBLE.includes(flag), false, flag);
  }
  assert.doesNotMatch(ASK_PREAMBLE, /(^|\s)--?[a-z]/i, 'no token that looks like a CLI flag');
  assert.equal(ASK_PREAMBLE.includes('@'), false);
});

test('withPreamble is pure: the same output for the same input, and the input string is not stored', () => {
  assert.equal(withPreamble('q'), withPreamble('q'));
  const a = withPreamble('a');
  const b = withPreamble('b');
  assert.notEqual(a, b);
  assert.equal(a.slice(0, -1), b.slice(0, -1));
});
