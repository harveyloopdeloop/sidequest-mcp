import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGY_ASK_FLAGS,
  AGY_CASK,
  AGY_PRINT_FLAGS,
  buildAgyAskArgv,
  printTimeoutSeconds,
} from '../src/providers/agy-argv.ts';
import {
  CODEX_ASK_FLAGS,
  CODEX_CASK,
  CODEX_OUTPUT_FILE,
  buildCodexAskArgv,
  wrapCodexPrompt,
} from '../src/providers/codex-argv.ts';
import { FORBIDDEN_FLAGS } from './helpers/forbidden-flags.ts';

/**
 * Pure argv snapshots (R011): nothing in this file spawns a process. The
 * arrays are compared element by element with the flags verified live (S02
 * research 4.1, extended by D047 on 2026-12-28), so any drift in the CLI
 * invocation fails the build, and the placement rules (`--` right before the
 * codex prompt, `-p` right before the agy prompt) are checked for every
 * prompt shape the schema allows. The builders see the prompt element as the
 * shared runner hands it over; the server preamble is tested in
 * test/ask-preamble.test.ts and end to end in test/ask.stdio.test.ts.
 */

const OUT = '/tmp/x/last-message.md';
const EFFORTS = ['low', 'medium', 'high'] as const;
const MODELS = [undefined, 'm', 'gpt-5.2-codex', 'openai/gpt-5'] as const;

/** Prompt shapes: flag-like, separator-like, whitespace, newlines, slash commands, unicode, the schema maximum. */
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

const CODEX_EXPECTED = [
  'exec',
  '--web-search',
  'live',
  '--sandbox',
  'read-only',
  '--ephemeral',
  '--skip-git-repo-check',
  '--json',
  '--disable',
  'shell_tool',
  '--disable',
  'unified_exec',
  '-c',
  'approval_policy="never"',
  '-o',
  OUT,
  '--',
  'What is new?',
];
/** Elements before the optional `--model` / `--effort` pairs: `exec`, the fixed flags, `-o`, the file. */
const CODEX_HEAD = CODEX_EXPECTED.indexOf('--');
/** Index of the first fixed flag and one past the last, for the constant check. */
const CODEX_FLAGS_END = CODEX_EXPECTED.indexOf('-o');

const AGY_EXPECTED = ['-p', 'q', '--output-format', 'json', '--print-timeout', '595s', '--disable-slash-commands'];

// codex

test('codex: exact argv for a plain prompt', () => {
  assert.deepEqual(buildCodexAskArgv({ prompt: 'What is new?', outputFile: OUT }), CODEX_EXPECTED);
});

test('codex: the exported constants are the snapshot pieces', () => {
  assert.deepEqual([...CODEX_ASK_FLAGS], CODEX_EXPECTED.slice(1, CODEX_FLAGS_END));
  assert.equal(CODEX_HEAD, 16);
  assert.equal(CODEX_OUTPUT_FILE, 'last-message.md');
  assert.equal(CODEX_CASK, 'codex');
});

test('codex: the shell tools are disabled and the approval policy is never (D047); every flag narrows the CLI', () => {
  const flags: string[] = [...CODEX_ASK_FLAGS];
  const disabled = flags.flatMap((element, index) => (element === '--disable' ? [flags[index + 1]] : []));
  assert.deepEqual(disabled, ['shell_tool', 'unified_exec'], 'exactly the two shell tools, in this order');
  assert.equal(flags.filter((element) => element === '-c').length, 1, '-c once');
  assert.equal(flags[flags.indexOf('-c') + 1], 'approval_policy="never"');
  assert.equal(flags.filter((element) => element.includes('approval_policy')).length, 1, 'one approval_policy override');
  assert.deepEqual(flags.slice(flags.indexOf('--sandbox'), flags.indexOf('--sandbox') + 2), ['--sandbox', 'read-only']);
  assert.ok(flags.includes('--ephemeral'));
  for (const absent of ['--mode', '--ask-for-approval', '-a', 'on-request', 'on-failure', 'untrusted', 'never']) {
    assert.equal(flags.includes(absent), false, `${absent} must not be a bare element`);
  }
});

test('codex: the --model and --effort pairs sit immediately before --', () => {
  const head = CODEX_EXPECTED.slice(0, CODEX_HEAD);
  const both = buildCodexAskArgv({ prompt: 'What is new?', outputFile: OUT, model: 'm', effort: 'high' });
  assert.deepEqual(both, [...head, '--model', 'm', '--effort', 'high', '--', 'What is new?']);

  const modelOnly = buildCodexAskArgv({ prompt: 'q', outputFile: OUT, model: 'gpt-5.2-codex' });
  assert.deepEqual(modelOnly, [...head, '--model', 'gpt-5.2-codex', '--', 'q']);

  const effortOnly = buildCodexAskArgv({ prompt: 'q', outputFile: OUT, effort: 'low' });
  assert.deepEqual(effortOnly, [...head, '--effort', 'low', '--', 'q']);
});

test('codex: a bare - prompt gets a trailing newline so codex never reads stdin', () => {
  assert.equal(wrapCodexPrompt('-'), '-\n');
  assert.equal(wrapCodexPrompt(' - '), ' - \n');
  for (const unchanged of ['--', '-x', '-p', 'a - b', 'What is new?', '']) {
    assert.equal(wrapCodexPrompt(unchanged), unchanged);
  }
  assert.deepEqual(buildCodexAskArgv({ prompt: '-', outputFile: OUT }), [...CODEX_EXPECTED.slice(0, CODEX_HEAD + 1), '-\n']);
  assert.equal(buildCodexAskArgv({ prompt: ' - ', outputFile: OUT }).at(-1), ' - \n');
});

test('codex: every prompt shape is exactly one element, the last one, preceded by --', () => {
  for (const prompt of PROMPTS) {
    for (const model of MODELS) {
      for (const effort of [undefined, ...EFFORTS]) {
        const argv = buildCodexAskArgv({ prompt, outputFile: OUT, model, effort });
        const label = `prompt ${JSON.stringify(prompt.slice(0, 20))} model ${model} effort ${effort}`;
        assert.equal(argv.length, CODEX_EXPECTED.length + (model ? 2 : 0) + (effort ? 2 : 0), label);
        assert.deepEqual(argv.slice(0, CODEX_HEAD), CODEX_EXPECTED.slice(0, CODEX_HEAD), label);
        assert.equal(argv.at(-2), '--', `-- must precede the prompt: ${label}`);
        assert.equal(argv.at(-1), wrapCodexPrompt(prompt), label);
        assert.equal(argv.slice(0, -2).includes('--'), false, `-- appears once: ${label}`);
        if (model) assert.equal(argv[argv.indexOf('--model') + 1], model, label);
        if (effort) assert.equal(argv[argv.indexOf('--effort') + 1], effort, label);
      }
    }
  }
});

// agy

test('agy: exact argv for a plain prompt', () => {
  assert.deepEqual(buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595 }), AGY_EXPECTED);
});

test('agy: the exported constants are the snapshot pieces', () => {
  assert.deepEqual([...AGY_ASK_FLAGS], ['--output-format', 'json']);
  assert.deepEqual([...AGY_PRINT_FLAGS], ['--disable-slash-commands']);
  assert.equal(AGY_CASK, 'antigravity-cli');
});

test('agy: no --mode flag is passed (D047: inert with --disable-slash-commands; headless print mode refuses tool calls on its own)', () => {
  for (const argv of [buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595 }), [...AGY_ASK_FLAGS, ...AGY_PRINT_FLAGS]]) {
    assert.equal(argv.includes('--mode'), false, JSON.stringify(argv));
    assert.equal(argv.includes('plan'), false, JSON.stringify(argv));
    assert.equal(argv.includes('auto'), false, JSON.stringify(argv));
  }
});

test('agy: --model then --effort are appended in that order', () => {
  assert.deepEqual(
    buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595, model: 'gemini-3-pro', effort: 'high' }),
    [...AGY_EXPECTED, '--model', 'gemini-3-pro', '--effort', 'high'],
  );
  assert.deepEqual(buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595, model: 'm' }), [...AGY_EXPECTED, '--model', 'm']);
  assert.deepEqual(buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595, effort: 'low' }), [...AGY_EXPECTED, '--effort', 'low']);
});

test('agy: argv[0] is -p and argv[1] is the prompt unchanged for every shape; --disable-slash-commands exactly once', () => {
  for (const prompt of PROMPTS) {
    for (const model of MODELS) {
      for (const effort of [undefined, ...EFFORTS]) {
        const argv = buildAgyAskArgv({ prompt, printTimeoutSeconds: 595, model, effort });
        const label = `prompt ${JSON.stringify(prompt.slice(0, 20))} model ${model} effort ${effort}`;
        assert.equal(argv.length, AGY_EXPECTED.length + (model ? 2 : 0) + (effort ? 2 : 0), label);
        assert.equal(argv[0], '-p', label);
        assert.equal(argv[1], prompt, `prompt must be passed unchanged: ${label}`);
        assert.deepEqual(argv.slice(2, AGY_EXPECTED.length), AGY_EXPECTED.slice(2), label);
        const flags = argv.slice(2);
        assert.equal(flags.filter((element) => element === '--disable-slash-commands').length, 1, `--disable-slash-commands once: ${label}`);
        assert.equal(flags.includes('--mode'), false, label);
        assert.match(flags[flags.indexOf('--print-timeout') + 1], /^\d+s$/, label);
        if (model) assert.equal(flags[flags.indexOf('--model') + 1], model, label);
        if (effort) assert.equal(flags[flags.indexOf('--effort') + 1], effort, label);
      }
    }
  }
});

test('printTimeoutSeconds is 5 s below the runner timeout and never below 1', () => {
  assert.equal(printTimeoutSeconds(600000), 595);
  assert.equal(printTimeoutSeconds(500), 1);
  assert.equal(printTimeoutSeconds(1), 1);
  assert.equal(printTimeoutSeconds(6999), 1);
  assert.equal(printTimeoutSeconds(7000), 2);
  assert.equal(printTimeoutSeconds(123456), 118);
  assert.equal(`${printTimeoutSeconds(1200000)}s`, '1195s');
});

// forbidden flags and purity

test('no forbidden flag is an element or a substring of any built argv', () => {
  assert.ok(FORBIDDEN_FLAGS.length >= 16, 'the forbidden list must be the full S02 list');
  for (const model of MODELS) {
    for (const effort of [undefined, ...EFFORTS]) {
      const built = {
        codex: buildCodexAskArgv({ prompt: 'q', outputFile: OUT, model, effort }),
        agy: buildAgyAskArgv({ prompt: 'q', printTimeoutSeconds: 595, model, effort }),
      };
      for (const [cli, argv] of Object.entries(built)) {
        for (const flag of FORBIDDEN_FLAGS) {
          assert.equal(argv.includes(flag), false, `${cli}: ${flag} must not be an element of ${JSON.stringify(argv)}`);
          assert.equal(
            argv.some((element) => element.includes(flag)),
            false,
            `${cli}: ${flag} must not be a substring in ${JSON.stringify(argv)}`,
          );
        }
      }
    }
  }
});

test('the fixed flag constants contain no forbidden flag', () => {
  for (const element of [...CODEX_ASK_FLAGS, ...AGY_ASK_FLAGS, ...AGY_PRINT_FLAGS]) {
    for (const flag of FORBIDDEN_FLAGS) {
      assert.equal(element.includes(flag), false, `${element} must not contain ${flag}`);
    }
  }
});

test('the builders are pure: a fresh array every call and the input is untouched', () => {
  const head = CODEX_EXPECTED.slice(0, CODEX_HEAD);
  const codexInput = { prompt: 'q', outputFile: OUT, model: 'm', effort: 'high' as const };
  const codexFirst = buildCodexAskArgv(codexInput);
  codexFirst[0] = 'changed';
  codexFirst.push('extra');
  assert.deepEqual(buildCodexAskArgv(codexInput), [...head, '--model', 'm', '--effort', 'high', '--', 'q']);
  assert.deepEqual(codexInput, { prompt: 'q', outputFile: OUT, model: 'm', effort: 'high' });

  const agyInput = { prompt: 'q', printTimeoutSeconds: 595, model: 'm', effort: 'high' as const };
  const agyFirst = buildAgyAskArgv(agyInput);
  agyFirst.length = 0;
  assert.deepEqual(buildAgyAskArgv(agyInput), [...AGY_EXPECTED, '--model', 'm', '--effort', 'high']);
  assert.deepEqual(agyInput, { prompt: 'q', printTimeoutSeconds: 595, model: 'm', effort: 'high' });
});
