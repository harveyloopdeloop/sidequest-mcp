import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { ProviderNotAvailable } from '../src/errors.ts';
import { clearHealthCache } from '../src/providers/cli-health.ts';
import { CODEX_SPEC } from '../src/providers/codex-cli.ts';
import { AGY_SPEC } from '../src/providers/gemini-cli.ts';
import {
  buildProviderIds,
  capabilitiesOf,
  getProvider,
  providerIds,
  providers,
  type AuthKind,
  type ProviderContext,
  type ProviderModule,
} from '../src/providers/index.ts';
import { CLEAN_PATH, NO_CLIPBOARD_PATH, SHIMS_DIR } from './helpers/client.ts';

const tmp = mkdtempSync(join(tmpdir(), 'sidequest-contract-'));
const emptyDir = join(tmp, 'empty-bin');
mkdirSync(emptyDir);
after(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => clearHealthCache());

const KEBAB_CASE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const AUTH_KINDS: readonly AuthKind[] = ['subscription-cli', 'handoff', 'api-key'];
const SPECS = { 'codex-cli': CODEX_SPEC, 'gemini-cli': AGY_SPEC } as const;

function cleanContext(): ProviderContext {
  return {
    config: { ...DEFAULT_CONFIG, binDirs: [], healthTimeoutMs: 300 },
    env: { PATH: `${emptyDir}:${CLEAN_PATH}`, HOME: tmp },
  };
}

function shimContext(): ProviderContext {
  return {
    config: { ...DEFAULT_CONFIG, binDirs: [], healthTimeoutMs: 300 },
    env: { PATH: `${SHIMS_DIR}:${CLEAN_PATH}`, HOME: tmp, SHIM_MODE: 'ok' },
  };
}

/** The plain app URLs the handoff providers must report (D015). */
const APP_URLS = {
  'chatgpt-app': 'https://chatgpt.com/',
  'gemini-app': 'https://gemini.google.com/app',
  'claude-app': 'https://claude.ai/new',
} as const;

/**
 * Context for the handoff round trip: a fresh state dir per call, clipboard
 * disabled and a PATH without `/usr/bin`, so the developer's clipboard is
 * never touched even if a check regressed.
 */
function handoffContext(): ProviderContext {
  const stateDir = mkdtempSync(join(tmp, 'state-'));
  return {
    config: { ...DEFAULT_CONFIG, binDirs: [], healthTimeoutMs: 300, stateDir, clipboard: false },
    env: { PATH: NO_CLIPBOARD_PATH, HOME: tmp },
  };
}

test('the registry has the five providers in fixed order', () => {
  assert.deepEqual(providerIds, ['codex-cli', 'gemini-cli', 'chatgpt-app', 'gemini-app', 'claude-app']);
  assert.deepEqual(
    providers.map((p) => p.id),
    ['codex-cli', 'gemini-cli', 'chatgpt-app', 'gemini-app', 'claude-app'],
  );
});

for (const p of providers) {
  test(`${p.id}: implements the ProviderModule contract`, () => {
    assert.match(p.id, KEBAB_CASE_ID);
    assert.equal(providers.filter((other) => other.id === p.id).length, 1, 'id must be unique');
    assert.equal(typeof p.displayName, 'string');
    assert.ok(p.displayName.length > 0, 'displayName must be non-empty');
    assert.ok(AUTH_KINDS.includes(p.auth), `auth must be one of ${AUTH_KINDS.join(', ')}`);
    // The CLI providers have 'ask' (S02); the app providers have 'research' by handoff (S03).
    assert.deepEqual(capabilitiesOf(p), p.auth === 'subscription-cli' ? ['ask'] : ['research']);
    assert.equal(typeof p.healthcheck, 'function');
  });

  test(`${p.id}: healthcheck on a machine without CLIs is honest and never leaks account details`, async () => {
    const started = performance.now();
    const health = await p.healthcheck(cleanContext());
    assert.ok(performance.now() - started < 6000, 'healthcheck must settle within 6 s');
    assert.equal(typeof health.ok, 'boolean');
    assert.equal(typeof health.line, 'string');
    assert.ok(!health.line.includes('@'), `health line must not contain an email: ${health.line}`);

    if (p.auth === 'handoff') {
      assert.deepEqual(health, { ok: true, line: 'ready (handoff)' });
      return;
    }
    assert.equal(p.auth, 'subscription-cli');
    const spec = SPECS[p.id as keyof typeof SPECS];
    assert.ok(spec, `no CliSpec registered in this test for ${p.id}`);
    assert.equal(health.ok, false);
    assert.ok(health.line.includes(`${spec.binName} not found on PATH`), health.line);
    assert.ok(health.line.includes(spec.installCommand), health.line);
    assert.ok(health.line.includes(spec.loginCommand), health.line);
    assert.equal('resolvedPath' in health, false);
  });

  test(`${p.id}: healthcheck with the status shims on PATH`, async () => {
    const health = await p.healthcheck(shimContext());
    assert.ok(!health.line.includes('@'), `health line must not contain an email: ${health.line}`);
    if (p.auth === 'handoff') {
      assert.deepEqual(health, { ok: true, line: 'ready (handoff)' });
      return;
    }
    const spec = SPECS[p.id as keyof typeof SPECS];
    assert.equal(health.ok, true);
    assert.equal(health.line, 'ready');
    assert.ok(
      health.resolvedPath?.startsWith(SHIMS_DIR),
      `resolvedPath must be inside the shims dir, got ${health.resolvedPath}`,
    );
    assert.equal(health.resolvedPath, join(SHIMS_DIR, spec.binName));
  });

  if (p.auth === 'subscription-cli') {
    test(`${p.id}: ask on a machine without CLIs rejects with ProviderNotAvailable naming the install and login commands`, async () => {
      assert.equal(typeof p.ask, 'function');
      const spec = SPECS[p.id as keyof typeof SPECS];
      await assert.rejects(
        p.ask!({ prompt: 'hi' }, cleanContext()),
        (e: unknown) =>
          e instanceof ProviderNotAvailable &&
          e.code === 'ProviderNotAvailable' &&
          e.message.includes(`${p.id} is not available`) &&
          e.message.includes(`${spec.binName} not found on PATH`) &&
          e.fix === `install with \`${spec.installCommand}\`, then run \`${spec.loginCommand}\``,
      );
    });

    test(`${p.id}: ask with the shims on PATH returns the shim answer and meta without the prompt`, async () => {
      const res = await p.ask!({ prompt: 'hi there' }, shimContext());
      assert.ok(res.text.startsWith('Shim '), res.text);
      assert.equal(res.meta?.exitCode, 0);
      assert.equal(typeof res.meta?.durationMs, 'number');
      const command = res.meta?.command;
      assert.equal(typeof command, 'string');
      assert.ok((command as string).includes('<prompt>'), command as string);
      assert.ok(!(command as string).includes('hi there'), 'meta.command must not carry the prompt');
    });
    test(`${p.id}: has no research (ask only, D019)`, () => {
      assert.equal(p.research, undefined);
    });
  } else {
    test(`${p.id}: has no ask (research by handoff only, D019)`, () => {
      assert.equal(p.ask, undefined);
    });

    test(`${p.id}: research has start, status, result and import`, () => {
      assert.ok(p.research, 'research must be present');
      assert.equal(typeof p.research.start, 'function');
      assert.equal(typeof p.research.status, 'function');
      assert.equal(typeof p.research.result, 'function');
      assert.equal(typeof p.research.import, 'function');
    });

    test(`${p.id}: in-process handoff round trip (start, status, result, import, result)`, async () => {
      const research = p.research!;
      const ctx = handoffContext();
      const brief = 'contract brief: compare transports';
      const started = await research.start({ brief }, ctx);
      assert.equal(started.provider, p.id);
      assert.equal(started.status, 'awaiting-user');
      assert.ok(started.prompt?.includes(brief), 'prompt must contain the brief');
      assert.ok(started.prompt?.includes('## Brief'), 'prompt must carry the ## Brief heading');
      assert.equal(started.appUrl, APP_URLS[p.id as keyof typeof APP_URLS]);
      assert.ok(
        String(started.meta?.clipboard).startsWith('disabled'),
        `clipboard must be disabled in this context, got ${String(started.meta?.clipboard)}`,
      );

      const status = await research.status(started.jobId, ctx);
      assert.equal(status.status, 'awaiting-user');
      assert.equal(status.prompt, started.prompt);
      assert.equal(status.appUrl, started.appUrl);
      const pending = await research.result(started.jobId, ctx);
      assert.equal(pending.status, 'awaiting-user');
      assert.equal('text' in pending, false, 'no text before the import');

      const imported = await research.import({ jobId: started.jobId, text: 'report' }, ctx);
      assert.equal(imported.status, 'done');
      assert.equal(imported.source, 'claude-code');
      assert.equal(imported.reportChars, 6);
      const done = await research.result(started.jobId, ctx);
      assert.equal(done.status, 'done');
      assert.equal(done.text, 'report');
    });
  }
}

test('getProvider returns registry entries and rejects unknown ids with a fix', () => {
  assert.equal(getProvider('codex-cli').id, 'codex-cli');
  assert.equal(getProvider('claude-app').displayName, 'Claude app (Research by handoff)');
  assert.throws(
    () => getProvider('nope'),
    (e: unknown) =>
      e instanceof ProviderNotAvailable &&
      e.code === 'ProviderNotAvailable' &&
      e.message.includes('"nope"') &&
      e.fix.includes('list_providers'),
  );
  assert.throws(() => getProvider(''), ProviderNotAvailable);
  assert.throws(() => getProvider('Codex-CLI'), ProviderNotAvailable);
});

function fakeProvider(id: string): ProviderModule {
  return {
    id,
    displayName: `fake ${id}`,
    auth: 'handoff',
    healthcheck: async () => ({ ok: true, line: 'ready (handoff)' }),
  };
}

test('buildProviderIds rejects empty, duplicate and non-kebab-case registries', () => {
  const expected = (e: unknown) =>
    e instanceof Error && e.message === 'provider registry is empty, has duplicate ids or a non-kebab-case id';
  assert.throws(() => buildProviderIds([]), expected);
  assert.throws(() => buildProviderIds([fakeProvider('a'), fakeProvider('a')]), expected);
  for (const bad of ['Codex', 'codex_cli', 'codex-', '-codex', 'codex--cli', '1codex', 'codex cli', '']) {
    assert.throws(() => buildProviderIds([fakeProvider(bad)]), expected, `id ${JSON.stringify(bad)} must be rejected`);
  }
  assert.deepEqual(buildProviderIds([fakeProvider('a'), fakeProvider('b-2')]), ['a', 'b-2']);
  assert.deepEqual(buildProviderIds(providers), providerIds);
});

test('capabilitiesOf derives from the optional members', () => {
  const base = fakeProvider('x');
  assert.deepEqual(capabilitiesOf(base), []);
  assert.deepEqual(capabilitiesOf({ ...base, ask: async () => ({ text: '' }) }), ['ask']);
  const research = {
    start: async () => ({ jobId: 'j', provider: 'x', status: 'awaiting-user' as const, createdAt: 'now' }),
    status: async () => ({ jobId: 'j', provider: 'x', status: 'done' as const, createdAt: 'now' }),
    result: async () => ({ jobId: 'j', provider: 'x', status: 'done' as const, createdAt: 'now' }),
    import: async () => ({ jobId: 'j', provider: 'x', status: 'done' as const, createdAt: 'now' }),
  };
  assert.deepEqual(capabilitiesOf({ ...base, research }), ['research']);
  assert.deepEqual(capabilitiesOf({ ...base, ask: async () => ({ text: '' }), research }), ['ask', 'research']);
});
