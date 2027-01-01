import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import { CapabilityNotSupported, ConfigError, JobNotFound, ProviderNotAvailable } from '../src/errors.ts';
import { createJob, type JobRecord } from '../src/jobs/store.ts';
import { providers } from '../src/providers/index.ts';
import type { ProviderModule } from '../src/providers/types.ts';
import { providerForJob, requireResearch } from '../src/tools/research.ts';

/**
 * Module-level tests of the job-to-provider mapping (D021: imported
 * directly). The stdio suite cannot inject a registry into the built server,
 * so the "stored provider is no longer registered" branch is proven here.
 * Nothing here starts a process or touches the clipboard: `providerForJob`
 * only reads the store, and `createJob` only writes it.
 */

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-research-handlers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(stateDir: string | undefined): Config {
  return { ...DEFAULT_CONFIG, stateDir };
}

/** An awaiting-user record whose stored provider is `provider` (the store does not validate provider ids). */
function record(stateDir: string, provider: string): JobRecord {
  return createJob(stateDir, {
    provider,
    mode: 'handoff',
    status: 'awaiting-user',
    brief: 'b',
    prompt: 'p',
    appUrl: 'https://example.invalid/',
  });
}

function moduleOf(id: string): ProviderModule {
  const found = providers.find((p) => p.id === id);
  assert.ok(found, `${id} must be registered`);
  return found;
}

test('providerForJob: a job started by chatgpt-app resolves to that module and its research capability', (t) => {
  const dir = scratch(t);
  const job = record(dir, 'chatgpt-app');
  const { provider, research } = providerForJob(config(dir), job.id, providers);
  assert.equal(provider.id, 'chatgpt-app');
  assert.equal(research, moduleOf('chatgpt-app').research);
});

test('providerForJob: no state dir is a ConfigError naming SIDEQUEST_STATE_DIR, before any read', () => {
  assert.throws(
    () => providerForJob(config(undefined), 'j_0000000000000000', providers),
    (e: unknown) => e instanceof ConfigError && e.message.includes('HOME') && e.fix.includes('SIDEQUEST_STATE_DIR'),
  );
});

test('providerForJob: a malformed or unknown id is JobNotFound before the registry is consulted', (t) => {
  const dir = scratch(t);
  // An empty registry would turn any lookup into ProviderNotAvailable; JobNotFound must come first.
  const empty: ProviderModule[] = [];
  for (const id of ['../etc', 'j', 'J_0000000000000000', 'j_0000000000000000', '']) {
    assert.throws(() => providerForJob(config(dir), id, empty), JobNotFound, id);
  }
});

test('providerForJob: a stored provider that is no longer registered is ProviderNotAvailable naming it', (t) => {
  const dir = scratch(t);
  const job = record(dir, 'ghost-app');
  assert.throws(
    () => providerForJob(config(dir), job.id, providers),
    (e: unknown) => e instanceof ProviderNotAvailable && e.message.includes('ghost-app') && e.fix.includes('list_providers'),
  );
});

test('providerForJob and requireResearch: a provider without research is CapabilityNotSupported pointing at ask', (t) => {
  const dir = scratch(t);
  const job = record(dir, 'codex-cli');
  assert.throws(
    () => providerForJob(config(dir), job.id, providers),
    (e: unknown) =>
      e instanceof CapabilityNotSupported &&
      e.message === 'codex-cli supports ask only' &&
      e.fix === 'call ask with provider codex-cli',
  );
  assert.throws(() => requireResearch(moduleOf('gemini-cli')), CapabilityNotSupported);
  for (const id of ['chatgpt-app', 'gemini-app', 'claude-app']) {
    assert.equal(requireResearch(moduleOf(id)), moduleOf(id).research, id);
  }
});
