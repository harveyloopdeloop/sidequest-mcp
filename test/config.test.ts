import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  CONFIG_DIR_NAME,
  CONFIG_FILE_NAME,
  DEFAULT_CONFIG,
  EFFORT_LEVELS,
  ENV_PREFIX,
  MODEL_NAME_PATTERN,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  STATE_DIR_NAME,
  isProviderEnabled,
  loadConfig,
  parseConfigFile,
  providerEnvKey,
  resolveConfigPath,
  resolveStateDir,
  type Config,
  type ConfigFileReader,
} from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { providerIds } from '../src/providers/index.ts';
import { MODEL_NAME_PATTERN as SCHEMA_MODEL_NAME_PATTERN } from '../src/tools/schemas.ts';

/**
 * Every case here is disk-independent: wherever HOME, XDG_CONFIG_HOME or
 * SIDEQUEST_CONFIG is set, the file reader is injected (`NO_FILE` or a stub
 * returning the file text), so the developer's real ~/.config is never read.
 * The two cases that use the default reader run under a mkdtemp HOME.
 */

const IDS = ['codex-cli', 'gemini-cli', 'chatgpt-app', 'gemini-app', 'claude-app'] as const;
/** The explicit config path every file-driven case resolves to. */
const FILE = '/x/config.json';
/** No file on "disk": the reader reports a missing file wherever the path resolves. */
const NO_FILE = { readFile: (() => undefined) as ConfigFileReader };

function json(value: unknown): string {
  return JSON.stringify(value);
}

/** loadConfig with SIDEQUEST_CONFIG pointing at FILE whose content is `text`. */
function withFile(text: string, env: NodeJS.ProcessEnv = {}, knownProviderIds?: readonly string[]): Config {
  return loadConfig({ SIDEQUEST_CONFIG: FILE, ...env }, { readFile: () => text, knownProviderIds });
}

/** loadConfig with SIDEQUEST_CONFIG pointing at FILE whose content is `json(value)`. */
function withJson(value: unknown, env: NodeJS.ProcessEnv = {}, knownProviderIds?: readonly string[]): Config {
  return withFile(json(value), env, knownProviderIds);
}

function assertConfigError(
  fn: () => unknown,
  inMessage: readonly string[],
  inFix: readonly string[] = [],
  label = 'call',
): void {
  assert.throws(
    fn,
    (e: unknown) => {
      assert.ok(e instanceof ConfigError, `${label} must throw ConfigError, threw ${String(e)}`);
      assert.equal(e.code, 'ConfigError');
      for (const needle of inMessage) {
        assert.ok(e.message.includes(needle), `${label}: message ${json(e.message)} must include ${json(needle)}`);
      }
      for (const needle of inFix) {
        assert.ok(e.fix.includes(needle), `${label}: fix ${json(e.fix)} must include ${json(needle)}`);
      }
      return true;
    },
    label,
  );
}

function scratchHome(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidequest-config-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// S01/S02 env keys (unchanged behaviour)
// ---------------------------------------------------------------------------

test('loadConfig({}) equals DEFAULT_CONFIG and does not alias it', () => {
  const cfg = loadConfig({});
  assert.deepEqual(cfg, DEFAULT_CONFIG);
  assert.notEqual(cfg.binDirs, DEFAULT_CONFIG.binDirs, 'binDirs must be a copy');
  assert.notEqual(cfg.binPaths, DEFAULT_CONFIG.binPaths, 'binPaths must be a fresh object');
  assert.notEqual(cfg.providers, DEFAULT_CONFIG.providers, 'providers must be a fresh object');
  assert.notEqual(cfg.configFile, DEFAULT_CONFIG.configFile, 'configFile must be a fresh object');
});

test('SIDEQUEST_BIN_DIRS replaces the fallback dirs; empty means none', () => {
  assert.deepEqual(loadConfig({ SIDEQUEST_BIN_DIRS: '' }).binDirs, []);
  assert.deepEqual(loadConfig({ SIDEQUEST_BIN_DIRS: '/a:/b' }).binDirs, ['/a', '/b']);
  assert.deepEqual(loadConfig({ SIDEQUEST_BIN_DIRS: ':/a:' }).binDirs, ['/a']);
  assert.deepEqual(loadConfig({ SIDEQUEST_BIN_DIRS: '::' }).binDirs, []);
});

test('explicit binary paths land in binPaths; empty values are ignored', () => {
  const cfg = loadConfig({ SIDEQUEST_CODEX_BIN: '/x/codex', SIDEQUEST_AGY_BIN: '/y/agy' });
  assert.deepEqual(cfg.binPaths, { codex: '/x/codex', agy: '/y/agy' });

  const onlyCodex = loadConfig({ SIDEQUEST_CODEX_BIN: '/x/codex' });
  assert.deepEqual(onlyCodex.binPaths, { codex: '/x/codex' });
  assert.equal('agy' in onlyCodex.binPaths, false);

  assert.deepEqual(loadConfig({ SIDEQUEST_CODEX_BIN: '', SIDEQUEST_AGY_BIN: '' }).binPaths, {});
});

test('SIDEQUEST_OUTPUT_CAP rejects anything but a positive integer', () => {
  for (const value of ['abc', '0', '-5', '1.5', '', ' 7', '7 ', '1e3']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_OUTPUT_CAP: value }),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.message.includes('SIDEQUEST_OUTPUT_CAP') &&
        e.message.includes(`"${value}"`) &&
        e.fix.includes('SIDEQUEST_OUTPUT_CAP'),
      `SIDEQUEST_OUTPUT_CAP=${JSON.stringify(value)} must throw ConfigError`,
    );
  }
  assert.equal(loadConfig({ SIDEQUEST_OUTPUT_CAP: '500' }).outputCap, 500);
  assert.equal(loadConfig({ SIDEQUEST_OUTPUT_CAP: '1' }).outputCap, 1);
});

test('SIDEQUEST_HEALTH_TIMEOUT_MS is validated the same way', () => {
  assert.equal(loadConfig({ SIDEQUEST_HEALTH_TIMEOUT_MS: '300' }).healthTimeoutMs, 300);
  for (const value of ['0', 'fast', '-1']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_HEALTH_TIMEOUT_MS: value }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('SIDEQUEST_HEALTH_TIMEOUT_MS'),
    );
  }
});

test('unrelated and unknown SIDEQUEST_* variables are ignored', () => {
  const cfg = loadConfig({ PATH: '/usr/bin', TMPDIR: '/tmp', SHELL: '/bin/zsh', SIDEQUEST_UNKNOWN: 'x' });
  assert.deepEqual(cfg, DEFAULT_CONFIG);
  // HOME is read (it resolves stateDir and the default config path) but changes nothing else.
  assert.deepEqual(loadConfig({ HOME: '/tmp' }, NO_FILE), {
    ...DEFAULT_CONFIG,
    stateDir: '/tmp/.local/state/sidequest-mcp',
    configFile: { path: '/tmp/.config/sidequest-mcp/config.json', loaded: false },
  });
});

test('package constants come from package.json', () => {
  assert.equal(PACKAGE_NAME, 'sidequest-mcp');
  assert.match(PACKAGE_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(ENV_PREFIX, 'SIDEQUEST_');
});

test('askTimeoutMs defaults to 1200000 (20 minutes) and SIDEQUEST_ASK_TIMEOUT_MS overrides it', () => {
  assert.equal(DEFAULT_CONFIG.askTimeoutMs, 1200000);
  assert.equal(loadConfig({}).askTimeoutMs, 1200000);
  assert.deepEqual(loadConfig({}), DEFAULT_CONFIG);
  assert.equal(loadConfig({ SIDEQUEST_ASK_TIMEOUT_MS: '500' }).askTimeoutMs, 500);
  assert.equal(loadConfig({ SIDEQUEST_ASK_TIMEOUT_MS: '1' }).askTimeoutMs, 1);
});

test('SIDEQUEST_ASK_TIMEOUT_MS rejects anything but a positive integer, naming the key in the fix', () => {
  for (const value of ['', 'abc', '0', '-5', '1.5', '600000ms', ' 7']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_ASK_TIMEOUT_MS: value }),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.code === 'ConfigError' &&
        e.message.includes('SIDEQUEST_ASK_TIMEOUT_MS') &&
        e.message.includes(`"${value}"`) &&
        e.fix.includes('SIDEQUEST_ASK_TIMEOUT_MS'),
      `SIDEQUEST_ASK_TIMEOUT_MS=${JSON.stringify(value)} must throw ConfigError`,
    );
  }
});

test('the ask and health timeouts are independent keys', () => {
  const cfg = loadConfig({ SIDEQUEST_ASK_TIMEOUT_MS: '7000', SIDEQUEST_HEALTH_TIMEOUT_MS: '300' });
  assert.equal(cfg.askTimeoutMs, 7000);
  assert.equal(cfg.healthTimeoutMs, 300);
  assert.equal(loadConfig({ SIDEQUEST_HEALTH_TIMEOUT_MS: '300' }).askTimeoutMs, 1200000);
});

// ---------------------------------------------------------------------------
// S03: state dir, clipboard and import cap
// ---------------------------------------------------------------------------

test('DEFAULT_CONFIG carries the S03 keys and loadConfig({}) still deep-equals it with the stateDir key present', () => {
  assert.equal(DEFAULT_CONFIG.stateDir, undefined);
  assert.equal(DEFAULT_CONFIG.clipboard, true);
  assert.equal(DEFAULT_CONFIG.importMaxBytes, 2097152);
  const cfg = loadConfig({});
  assert.deepEqual(cfg, DEFAULT_CONFIG);
  assert.ok('stateDir' in cfg, 'stateDir must be an own key even when undefined');
  assert.equal(STATE_DIR_NAME, 'sidequest-mcp');
  assert.equal(STATE_DIR_NAME, PACKAGE_NAME);
});

test('resolveStateDir: SIDEQUEST_STATE_DIR wins over XDG_STATE_HOME and HOME and is used as given', () => {
  const env = { SIDEQUEST_STATE_DIR: '/x', XDG_STATE_HOME: '/s', HOME: '/h' };
  assert.equal(resolveStateDir(env), '/x');
  assert.equal(loadConfig(env, NO_FILE).stateDir, '/x');
  assert.equal(resolveStateDir({ SIDEQUEST_STATE_DIR: '/x/' }), '/x/', 'the override is not normalised');
});

test('resolveStateDir: an absolute XDG_STATE_HOME beats HOME; a relative one is ignored (XDG spec)', () => {
  assert.equal(resolveStateDir({ XDG_STATE_HOME: '/s', HOME: '/h' }), '/s/sidequest-mcp');
  assert.equal(loadConfig({ XDG_STATE_HOME: '/s', HOME: '/h' }, NO_FILE).stateDir, '/s/sidequest-mcp');
  assert.equal(resolveStateDir({ XDG_STATE_HOME: 'rel', HOME: '/h' }), '/h/.local/state/sidequest-mcp');
  assert.equal(resolveStateDir({ XDG_STATE_HOME: '', HOME: '/h' }), '/h/.local/state/sidequest-mcp');
  assert.equal(resolveStateDir({ XDG_STATE_HOME: 'rel' }), undefined);
});

test('resolveStateDir: HOME alone gives ~/.local/state/sidequest-mcp; nothing usable gives undefined', () => {
  assert.equal(resolveStateDir({ HOME: '/h' }), '/h/.local/state/sidequest-mcp');
  assert.equal(loadConfig({ HOME: '/h' }, NO_FILE).stateDir, '/h/.local/state/sidequest-mcp');
  assert.equal(resolveStateDir({}), undefined);
  assert.equal(resolveStateDir({ HOME: '' }), undefined);
  assert.equal(resolveStateDir({ HOME: 'relative/home' }), undefined);
  assert.equal(loadConfig({ PATH: '/usr/bin' }).stateDir, undefined);
  assert.doesNotThrow(() => loadConfig({ PATH: '/usr/bin' }), 'a missing HOME must not break startup (ask keeps working)');
});

test('SIDEQUEST_STATE_DIR must be absolute; empty means unset', () => {
  for (const value of ['rel', 'state/dir', './x', '~/state']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_STATE_DIR: value, HOME: '/h' }, NO_FILE),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.code === 'ConfigError' &&
        e.message.includes('SIDEQUEST_STATE_DIR') &&
        e.message.includes(`"${value}"`) &&
        e.fix.includes('SIDEQUEST_STATE_DIR'),
      `SIDEQUEST_STATE_DIR=${JSON.stringify(value)} must throw ConfigError`,
    );
  }
  assert.equal(loadConfig({ SIDEQUEST_STATE_DIR: '', HOME: '/h' }, NO_FILE).stateDir, '/h/.local/state/sidequest-mcp');
  assert.equal(loadConfig({ SIDEQUEST_STATE_DIR: '' }).stateDir, undefined);
});

test('SIDEQUEST_CLIPBOARD accepts the usual boolean spellings, case-insensitive and trimmed', () => {
  assert.equal(loadConfig({}).clipboard, true);
  for (const value of ['1', 'true', 'on', 'yes', 'TRUE', 'On', 'YES', ' yes ']) {
    assert.equal(loadConfig({ SIDEQUEST_CLIPBOARD: value }).clipboard, true, `${JSON.stringify(value)} must be true`);
  }
  for (const value of ['0', 'false', 'off', 'no', 'FALSE', 'Off', 'NO', ' 0 ']) {
    assert.equal(loadConfig({ SIDEQUEST_CLIPBOARD: value }).clipboard, false, `${JSON.stringify(value)} must be false`);
  }
});

test('SIDEQUEST_CLIPBOARD rejects anything else, naming the key in message and fix', () => {
  for (const value of ['maybe', '', '2', 'yes please', 'nope', '-1']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_CLIPBOARD: value }),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.code === 'ConfigError' &&
        e.message.includes('SIDEQUEST_CLIPBOARD') &&
        e.message.includes(`"${value}"`) &&
        e.fix.includes('SIDEQUEST_CLIPBOARD'),
      `SIDEQUEST_CLIPBOARD=${JSON.stringify(value)} must throw ConfigError`,
    );
  }
});

test('SIDEQUEST_IMPORT_MAX_BYTES is a positive integer with a 2 MiB default', () => {
  assert.equal(loadConfig({}).importMaxBytes, 2 * 1024 * 1024);
  assert.equal(loadConfig({ SIDEQUEST_IMPORT_MAX_BYTES: '5' }).importMaxBytes, 5);
  assert.equal(loadConfig({ SIDEQUEST_IMPORT_MAX_BYTES: '1' }).importMaxBytes, 1);
  for (const value of ['abc', '0', '', '-1', '1.5', '2MB']) {
    assert.throws(
      () => loadConfig({ SIDEQUEST_IMPORT_MAX_BYTES: value }),
      (e: unknown) =>
        e instanceof ConfigError &&
        e.message.includes('SIDEQUEST_IMPORT_MAX_BYTES') &&
        e.message.includes(`"${value}"`) &&
        e.fix.includes('SIDEQUEST_IMPORT_MAX_BYTES'),
      `SIDEQUEST_IMPORT_MAX_BYTES=${JSON.stringify(value)} must throw ConfigError`,
    );
  }
});

test('the S03 keys are independent of each other and of the S01/S02 keys', () => {
  const cfg = loadConfig({
    SIDEQUEST_STATE_DIR: '/x',
    SIDEQUEST_CLIPBOARD: 'off',
    SIDEQUEST_IMPORT_MAX_BYTES: '1024',
    SIDEQUEST_OUTPUT_CAP: '500',
  });
  assert.equal(cfg.stateDir, '/x');
  assert.equal(cfg.clipboard, false);
  assert.equal(cfg.importMaxBytes, 1024);
  assert.equal(cfg.outputCap, 500);
  assert.equal(cfg.askTimeoutMs, DEFAULT_CONFIG.askTimeoutMs);
  assert.deepEqual(cfg.binDirs, DEFAULT_CONFIG.binDirs);
});

// ---------------------------------------------------------------------------
// S04: the new keys in DEFAULT_CONFIG and the shared constants
// ---------------------------------------------------------------------------

test('DEFAULT_CONFIG carries the S04 keys (all providers enabled, no defaults, no file) and loadConfig({}) still deep-equals it', () => {
  assert.equal(DEFAULT_CONFIG.enabledProviders, undefined);
  assert.deepEqual(DEFAULT_CONFIG.providers, {});
  assert.deepEqual(DEFAULT_CONFIG.configFile, { path: undefined, loaded: false });
  const cfg = loadConfig({});
  assert.deepEqual(cfg, DEFAULT_CONFIG);
  assert.ok('enabledProviders' in cfg, 'enabledProviders must be an own key even when undefined');
  assert.ok('configFile' in cfg);
  assert.equal(CONFIG_DIR_NAME, 'sidequest-mcp');
  assert.equal(CONFIG_DIR_NAME, STATE_DIR_NAME);
  assert.equal(CONFIG_FILE_NAME, 'config.json');
});

test('MODEL_NAME_PATTERN is defined in config.ts and re-exported unchanged by schemas.ts; EFFORT_LEVELS is low/medium/high', () => {
  assert.equal(SCHEMA_MODEL_NAME_PATTERN, MODEL_NAME_PATTERN, 'schemas.ts must re-export the same RegExp object');
  assert.equal(MODEL_NAME_PATTERN.test('gpt-5.2-codex'), true);
  assert.equal(MODEL_NAME_PATTERN.test('-x'), false);
  assert.equal(MODEL_NAME_PATTERN.test('a b'), false);
  assert.deepEqual([...EFFORT_LEVELS], ['low', 'medium', 'high']);
});

// ---------------------------------------------------------------------------
// S04: resolveConfigPath
// ---------------------------------------------------------------------------

test('resolveConfigPath: SIDEQUEST_CONFIG (absolute) > XDG_CONFIG_HOME (absolute) > HOME > undefined', () => {
  assert.equal(resolveConfigPath({ SIDEQUEST_CONFIG: '/c/x.json', XDG_CONFIG_HOME: '/x', HOME: '/h' }), '/c/x.json');
  assert.equal(resolveConfigPath({ SIDEQUEST_CONFIG: '/c/x.json/' }), '/c/x.json/', 'used as given, not normalised');
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: '/x', HOME: '/h' }), '/x/sidequest-mcp/config.json');
  assert.equal(resolveConfigPath({ HOME: '/h' }), '/h/.config/sidequest-mcp/config.json');
  assert.equal(resolveConfigPath({}), undefined);
  assert.equal(resolveConfigPath({ PATH: '/usr/bin' }), undefined);
});

test('resolveConfigPath: a relative XDG_CONFIG_HOME is ignored (XDG spec); empty values mean unset; a relative HOME gives undefined', () => {
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: 'rel', HOME: '/h' }), '/h/.config/sidequest-mcp/config.json');
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: '', HOME: '/h' }), '/h/.config/sidequest-mcp/config.json');
  assert.equal(resolveConfigPath({ SIDEQUEST_CONFIG: '', HOME: '/h' }), '/h/.config/sidequest-mcp/config.json');
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: 'rel' }), undefined);
  assert.equal(resolveConfigPath({ HOME: '' }), undefined);
  assert.equal(resolveConfigPath({ HOME: 'relative/home' }), undefined);
});

test('resolveConfigPath: a relative SIDEQUEST_CONFIG is a ConfigError naming the key and the value', () => {
  for (const value of ['rel.json', 'conf/config.json', './x.json', '~/config.json']) {
    assertConfigError(
      () => resolveConfigPath({ SIDEQUEST_CONFIG: value, HOME: '/h' }),
      ['SIDEQUEST_CONFIG', `"${value}"`],
      ['SIDEQUEST_CONFIG'],
      `SIDEQUEST_CONFIG=${json(value)}`,
    );
    assertConfigError(() => loadConfig({ SIDEQUEST_CONFIG: value }, NO_FILE), ['SIDEQUEST_CONFIG'], ['SIDEQUEST_CONFIG']);
  }
});

// ---------------------------------------------------------------------------
// S04: reading the file
// ---------------------------------------------------------------------------

test('loadConfig never calls the reader when no path resolves', () => {
  let calls = 0;
  const readFile: ConfigFileReader = () => {
    calls += 1;
    return undefined;
  };
  assert.deepEqual(loadConfig({}, { readFile }), DEFAULT_CONFIG);
  assert.deepEqual(loadConfig({ PATH: '/usr/bin', SIDEQUEST_OUTPUT_CAP: '7' }, { readFile }).outputCap, 7);
  assert.equal(calls, 0);
});

test('a missing file at the default path is silent: defaults with configFile.loaded false, reader called once with the resolved path', () => {
  const seen: string[] = [];
  const readFile: ConfigFileReader = (path) => {
    seen.push(path);
    return undefined;
  };
  const cfg = loadConfig({ HOME: '/h' }, { readFile });
  assert.deepEqual(seen, ['/h/.config/sidequest-mcp/config.json']);
  assert.deepEqual(cfg, {
    ...DEFAULT_CONFIG,
    stateDir: '/h/.local/state/sidequest-mcp',
    configFile: { path: '/h/.config/sidequest-mcp/config.json', loaded: false },
  });
  const xdg = loadConfig({ XDG_CONFIG_HOME: '/x', HOME: '/h' }, { readFile });
  assert.deepEqual(xdg.configFile, { path: '/x/sidequest-mcp/config.json', loaded: false });
});

test('a reader throwing ENOENT counts as no file at the default path', () => {
  const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
  const readFile: ConfigFileReader = () => {
    throw enoent;
  };
  const cfg = loadConfig({ HOME: '/h' }, { readFile });
  assert.deepEqual(cfg.configFile, { path: '/h/.config/sidequest-mcp/config.json', loaded: false });
  assert.equal(cfg.outputCap, DEFAULT_CONFIG.outputCap);
});

test('an explicit SIDEQUEST_CONFIG that is missing is a ConfigError naming the key and the path', () => {
  assertConfigError(() => loadConfig({ SIDEQUEST_CONFIG: '/c/x.json' }, NO_FILE), ['SIDEQUEST_CONFIG', '/c/x.json'], ['SIDEQUEST_CONFIG']);
  const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
  assertConfigError(
    () =>
      loadConfig(
        { SIDEQUEST_CONFIG: '/c/x.json' },
        {
          readFile: () => {
            throw enoent;
          },
        },
      ),
    ['SIDEQUEST_CONFIG', '/c/x.json'],
    ['SIDEQUEST_CONFIG'],
  );
});

test('a reader failing with another errno (EACCES) is a ConfigError naming the path and the code, at the default and the explicit path', () => {
  const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const readFile: ConfigFileReader = () => {
    throw eacces;
  };
  assertConfigError(
    () => loadConfig({ HOME: '/h' }, { readFile }),
    ['/h/.config/sidequest-mcp/config.json', 'EACCES'],
    ['/h/.config/sidequest-mcp/config.json', 'SIDEQUEST_CONFIG'],
  );
  assertConfigError(() => loadConfig({ SIDEQUEST_CONFIG: '/c/x.json' }, { readFile }), ['/c/x.json', 'EACCES'], ['/c/x.json']);
  // An error without a code is reported with its message.
  assertConfigError(
    () =>
      loadConfig(
        { HOME: '/h' },
        {
          readFile: () => {
            throw new Error('disk on fire');
          },
        },
      ),
    ['/h/.config/sidequest-mcp/config.json', 'disk on fire'],
  );
});

test('a ConfigError thrown by the reader passes through unchanged', () => {
  const own = new ConfigError('custom', 'custom fix');
  assert.throws(
    () =>
      loadConfig(
        { HOME: '/h' },
        {
          readFile: () => {
            throw own;
          },
        },
      ),
    (e: unknown) => e === own,
  );
});

test('configFile.loaded is true after a read and the path is the one that resolved', () => {
  const cfg = loadConfig({ HOME: '/h' }, { readFile: () => '{}' });
  assert.deepEqual(cfg, {
    ...DEFAULT_CONFIG,
    stateDir: '/h/.local/state/sidequest-mcp',
    configFile: { path: '/h/.config/sidequest-mcp/config.json', loaded: true },
  });
  assert.deepEqual(withFile('{}').configFile, { path: FILE, loaded: true });
  assert.deepEqual(withFile('{}'), { ...DEFAULT_CONFIG, configFile: { path: FILE, loaded: true } });
});

// ---------------------------------------------------------------------------
// S04: parseConfigFile shape and type validation
// ---------------------------------------------------------------------------

test('parseConfigFile: malformed JSON is a ConfigError naming the path', () => {
  for (const text of ['{', '{"outputCap": 1,}', '', 'outputCap: 1', "{'a': 1}"]) {
    assertConfigError(() => parseConfigFile(text, FILE), [FILE, 'invalid JSON'], [FILE], `text ${json(text)}`);
  }
  assertConfigError(() => withFile('{'), [FILE, 'invalid JSON'], [FILE]);
});

test('parseConfigFile: a root that is not a plain object is a ConfigError naming the path', () => {
  for (const text of ['[]', '"x"', 'null', '1', 'true', '[{"outputCap": 1}]']) {
    assertConfigError(() => parseConfigFile(text, FILE), [FILE, 'JSON object'], [FILE], `root ${text}`);
  }
  assert.deepEqual(parseConfigFile('{}', FILE), {});
});

test('parseConfigFile: an unknown key, nested or not, names the key and the path in message and fix', () => {
  assertConfigError(() => parseConfigFile(json({ outputcap: 1 }), FILE), [FILE, 'unknown key "outputcap"'], ['"outputcap"', FILE]);
  assertConfigError(() => parseConfigFile(json({ healthCacheMs: 1 }), FILE), [FILE, '"healthCacheMs"'], ['"healthCacheMs"', FILE]);
  assertConfigError(
    () => parseConfigFile(json({ binPaths: { gemini: '/x/gemini' } }), FILE),
    [FILE, '"binPaths.gemini"'],
    ['"binPaths.gemini"', FILE],
  );
  assertConfigError(
    () => parseConfigFile(json({ providers: { 'codex-cli': { model: 'x' } } }), FILE),
    [FILE, '"providers.codex-cli.model"'],
    ['"providers.codex-cli.model"', FILE],
  );
  assertConfigError(() => withJson({ nope: 1 }), [FILE, '"nope"'], ['"nope"', FILE]);
});

const WRONG_TYPES: ReadonlyArray<readonly [string, unknown]> = [
  ['outputCap', 'abc'],
  ['outputCap', 0],
  ['outputCap', 1.5],
  ['outputCap', -1],
  ['outputCap', true],
  ['outputCap', null],
  ['binDirs', '/a'],
  ['binDirs', [1]],
  ['binDirs', { 0: '/a' }],
  ['binPaths', '/x/codex'],
  ['binPaths', ['/x/codex']],
  ['binPaths', { codex: 5 }],
  ['healthTimeoutMs', '5000'],
  ['healthTimeoutMs', 0],
  ['askTimeoutMs', null],
  ['askTimeoutMs', 2.5],
  ['stateDir', 5],
  ['stateDir', ['/s']],
  ['stateDir', ''],
  ['clipboard', 'yes'],
  ['clipboard', 1],
  ['importMaxBytes', '1'],
  ['importMaxBytes', 0],
  ['enabledProviders', 'codex-cli'],
  ['enabledProviders', [1]],
  ['enabledProviders', ['']],
  ['providers', []],
  ['providers', 'codex-cli'],
  ['providers', { 'codex-cli': 'medium' }],
  ['providers', { 'codex-cli': { defaultModel: 5 } }],
  ['providers', { 'codex-cli': { defaultEffort: 2 } }],
];

test('parseConfigFile: a wrong type or range for any key is a ConfigError naming the key and the path in message and fix', () => {
  for (const [key, value] of WRONG_TYPES) {
    const label = `${key}=${json(value)}`;
    assertConfigError(() => parseConfigFile(json({ [key]: value }), FILE), [FILE, key], [key, FILE], label);
    assertConfigError(() => withJson({ [key]: value }), [FILE, key], [key, FILE], `loadConfig ${label}`);
  }
});

test('parseConfigFile: relative paths in binDirs, binPaths and stateDir are rejected with the dotted key', () => {
  assertConfigError(() => parseConfigFile(json({ binDirs: ['/a', 'rel'] }), FILE), [FILE, 'binDirs.1', 'absolute', '"rel"'], ['binDirs.1', FILE]);
  assertConfigError(
    () => parseConfigFile(json({ binPaths: { codex: 'rel/codex' } }), FILE),
    [FILE, 'binPaths.codex', 'absolute'],
    ['binPaths.codex', FILE],
  );
  assertConfigError(() => parseConfigFile(json({ binPaths: { agy: './agy' } }), FILE), [FILE, 'binPaths.agy', 'absolute'], ['binPaths.agy']);
  assertConfigError(() => parseConfigFile(json({ stateDir: 'state' }), FILE), [FILE, 'stateDir', 'absolute'], ['stateDir', FILE]);
  assertConfigError(() => parseConfigFile(json({ stateDir: '~/state' }), FILE), [FILE, 'stateDir', 'absolute'], ['stateDir', FILE]);
});

test('parseConfigFile: enabledProviders must be non-empty; ids are checked against knownProviderIds when given', () => {
  assertConfigError(() => parseConfigFile(json({ enabledProviders: [] }), FILE), [FILE, 'enabledProviders'], ['enabledProviders', FILE]);
  assertConfigError(
    () => parseConfigFile(json({ enabledProviders: ['codex-cli', 'nope'] }), FILE, IDS),
    [FILE, 'enabledProviders', '"nope"', 'codex-cli, gemini-cli, chatgpt-app, gemini-app, claude-app'],
    ['codex-cli, gemini-cli, chatgpt-app, gemini-app, claude-app'],
  );
  assertConfigError(
    () => parseConfigFile(json({ providers: { nope: { defaultEffort: 'low' } } }), FILE, IDS),
    [FILE, 'providers.nope', '"nope"', 'codex-cli'],
    ['codex-cli'],
  );
  // Without knownProviderIds any id is accepted (the pure loader does not know the registry).
  assert.deepEqual(parseConfigFile(json({ enabledProviders: ['nope'] }), FILE), { enabledProviders: ['nope'] });
  assert.deepEqual(parseConfigFile(json({ providers: { nope: {} } }), FILE), { providers: { nope: {} } });
  assert.deepEqual(parseConfigFile(json({ enabledProviders: ['gemini-cli'] }), FILE, IDS), { enabledProviders: ['gemini-cli'] });
  assertConfigError(() => withJson({ enabledProviders: ['nope'] }, {}, IDS), [FILE, 'enabledProviders', '"nope"']);
  assert.deepEqual(withJson({ enabledProviders: ['nope'] }).enabledProviders, ['nope']);
});

test('parseConfigFile: defaultModel must match MODEL_NAME_PATTERN and defaultEffort must be low/medium/high', () => {
  for (const model of ['-x', 'a b', '', '--model', 'x'.repeat(201)]) {
    assertConfigError(
      () => parseConfigFile(json({ providers: { 'codex-cli': { defaultModel: model } } }), FILE),
      [FILE, 'providers.codex-cli.defaultModel'],
      ['providers.codex-cli.defaultModel', FILE],
      `defaultModel=${json(model)}`,
    );
  }
  for (const effort of ['max', 'HIGH', '', 'medium ']) {
    assertConfigError(
      () => parseConfigFile(json({ providers: { 'gemini-cli': { defaultEffort: effort } } }), FILE),
      [FILE, 'providers.gemini-cli.defaultEffort', json(effort)],
      ['providers.gemini-cli.defaultEffort', FILE],
      `defaultEffort=${json(effort)}`,
    );
  }
  assert.deepEqual(parseConfigFile(json({ providers: { 'codex-cli': { defaultModel: 'gpt-5.2-codex', defaultEffort: 'high' } } }), FILE, IDS), {
    providers: { 'codex-cli': { defaultModel: 'gpt-5.2-codex', defaultEffort: 'high' } },
  });
});

test('parseConfigFile: a full valid file round-trips and long offending values are clipped in the message', () => {
  const full = {
    outputCap: 1,
    binDirs: ['/a'],
    binPaths: { codex: '/a/codex', agy: '/a/agy' },
    healthTimeoutMs: 2,
    askTimeoutMs: 3,
    stateDir: '/s',
    clipboard: false,
    importMaxBytes: 4,
    enabledProviders: ['codex-cli'],
    providers: { 'codex-cli': { defaultModel: 'm', defaultEffort: 'low' } },
  };
  assert.deepEqual(parseConfigFile(json(full), FILE, IDS), full);
  assert.throws(
    () => parseConfigFile(json({ outputCap: 'x'.repeat(1000) }), FILE),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(e.message.length < 400, `message must be clipped, got ${e.message.length} chars`);
      assert.ok(e.message.includes('...'));
      assert.ok(e.message.includes('outputCap'));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// S04: precedence per key (default < file < env)
// ---------------------------------------------------------------------------

test('precedence: file beats default and env beats file for every integer key and clipboard', () => {
  const file = { outputCap: 500, healthTimeoutMs: 100, askTimeoutMs: 200, importMaxBytes: 300, clipboard: false };
  const fromFile = withJson(file);
  assert.equal(fromFile.outputCap, 500);
  assert.equal(fromFile.healthTimeoutMs, 100);
  assert.equal(fromFile.askTimeoutMs, 200);
  assert.equal(fromFile.importMaxBytes, 300);
  assert.equal(fromFile.clipboard, false);
  assert.equal(fromFile.healthCacheMs, DEFAULT_CONFIG.healthCacheMs, 'healthCacheMs is not a file key');

  const fromEnv = withJson(file, {
    SIDEQUEST_OUTPUT_CAP: '700',
    SIDEQUEST_HEALTH_TIMEOUT_MS: '101',
    SIDEQUEST_ASK_TIMEOUT_MS: '201',
    SIDEQUEST_IMPORT_MAX_BYTES: '301',
    SIDEQUEST_CLIPBOARD: 'on',
  });
  assert.equal(fromEnv.outputCap, 700);
  assert.equal(fromEnv.healthTimeoutMs, 101);
  assert.equal(fromEnv.askTimeoutMs, 201);
  assert.equal(fromEnv.importMaxBytes, 301);
  assert.equal(fromEnv.clipboard, true);
  // A bad env value still fails naming the env key, even with a valid file value underneath.
  assertConfigError(() => withJson(file, { SIDEQUEST_OUTPUT_CAP: 'abc' }), ['SIDEQUEST_OUTPUT_CAP'], ['SIDEQUEST_OUTPUT_CAP']);
});

test('precedence: binDirs from the file beats the default; SIDEQUEST_BIN_DIRS beats the file, including the empty list', () => {
  const file = { binDirs: ['/f/bin', '/f/sbin'] };
  assert.deepEqual(withJson(file).binDirs, ['/f/bin', '/f/sbin']);
  assert.deepEqual(withJson(file, { SIDEQUEST_BIN_DIRS: '/e/bin' }).binDirs, ['/e/bin']);
  assert.deepEqual(withJson(file, { SIDEQUEST_BIN_DIRS: '' }).binDirs, []);
  assert.deepEqual(withJson({ binDirs: [] }).binDirs, []);
  assert.deepEqual(withJson({}).binDirs, DEFAULT_CONFIG.binDirs);
});

test('precedence: binPaths merge entry by entry, file agy plus env codex, env codex over file codex', () => {
  assert.deepEqual(withJson({ binPaths: { agy: '/f/agy' } }).binPaths, { agy: '/f/agy' });
  assert.deepEqual(withJson({ binPaths: { agy: '/f/agy' } }, { SIDEQUEST_CODEX_BIN: '/e/codex' }).binPaths, {
    agy: '/f/agy',
    codex: '/e/codex',
  });
  assert.deepEqual(withJson({ binPaths: { codex: '/f/codex', agy: '/f/agy' } }, { SIDEQUEST_CODEX_BIN: '/e/codex' }).binPaths, {
    codex: '/e/codex',
    agy: '/f/agy',
  });
  assert.deepEqual(withJson({ binPaths: { codex: '/f/codex' } }, { SIDEQUEST_CODEX_BIN: '' }).binPaths, { codex: '/f/codex' });
  assert.deepEqual(withJson({ binPaths: {} }).binPaths, {});
});

test('precedence: stateDir is SIDEQUEST_STATE_DIR > file stateDir > XDG_STATE_HOME > HOME', () => {
  const file = json({ stateDir: '/f/state' });
  const all = { SIDEQUEST_STATE_DIR: '/e/state', XDG_STATE_HOME: '/x', HOME: '/h' };
  assert.equal(withFile(file, all).stateDir, '/e/state');
  assert.equal(withFile(file, { XDG_STATE_HOME: '/x', HOME: '/h' }).stateDir, '/f/state');
  assert.equal(withFile(file, { HOME: '/h' }).stateDir, '/f/state');
  assert.equal(withFile(file).stateDir, '/f/state');
  assert.equal(withFile('{}', { XDG_STATE_HOME: '/x', HOME: '/h' }).stateDir, '/x/sidequest-mcp');
  assert.equal(withFile('{}', { HOME: '/h' }).stateDir, '/h/.local/state/sidequest-mcp');
  assert.equal(withFile('{}').stateDir, undefined);
  // resolveStateDir with and without the file argument
  assert.equal(resolveStateDir({ XDG_STATE_HOME: '/x' }, '/f/state'), '/f/state');
  assert.equal(resolveStateDir({ SIDEQUEST_STATE_DIR: '/e/state' }, '/f/state'), '/e/state');
  assert.equal(resolveStateDir({ XDG_STATE_HOME: '/x' }), '/x/sidequest-mcp');
  assert.equal(resolveStateDir({}, undefined), undefined);
});

// ---------------------------------------------------------------------------
// S04: enabledProviders
// ---------------------------------------------------------------------------

test('SIDEQUEST_ENABLED_PROVIDERS is a comma list: trimmed, empty entries dropped, duplicates collapsed', () => {
  assert.deepEqual(loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli, gemini-cli' }).enabledProviders, ['codex-cli', 'gemini-cli']);
  assert.deepEqual(loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli,,codex-cli, ' }).enabledProviders, ['codex-cli']);
  assert.deepEqual(loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: 'gemini-cli' }, { knownProviderIds: IDS }).enabledProviders, ['gemini-cli']);
});

test('SIDEQUEST_ENABLED_PROVIDERS set but empty is a ConfigError naming the key', () => {
  for (const value of ['', ' ', ',', ' , ']) {
    assertConfigError(
      () => loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: value }),
      ['SIDEQUEST_ENABLED_PROVIDERS', json(value)],
      ['SIDEQUEST_ENABLED_PROVIDERS'],
      `SIDEQUEST_ENABLED_PROVIDERS=${json(value)}`,
    );
  }
});

test('SIDEQUEST_ENABLED_PROVIDERS with an unknown id is a ConfigError listing the valid ids when knownProviderIds is given', () => {
  assertConfigError(
    () => loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli,nope' }, { knownProviderIds: IDS }),
    ['SIDEQUEST_ENABLED_PROVIDERS', '"nope"', 'codex-cli, gemini-cli, chatgpt-app, gemini-app, claude-app'],
    ['SIDEQUEST_ENABLED_PROVIDERS', 'codex-cli'],
  );
  assert.deepEqual(loadConfig({ SIDEQUEST_ENABLED_PROVIDERS: 'nope' }).enabledProviders, ['nope'], 'accepted without knownProviderIds');
});

test('enabledProviders: env beats file, file beats the all-enabled default', () => {
  assert.deepEqual(withJson({ enabledProviders: ['gemini-cli'] }, {}, IDS).enabledProviders, ['gemini-cli']);
  assert.deepEqual(withJson({ enabledProviders: ['gemini-cli'] }, { SIDEQUEST_ENABLED_PROVIDERS: 'codex-cli' }, IDS).enabledProviders, [
    'codex-cli',
  ]);
  assert.equal(withJson({}, {}, IDS).enabledProviders, undefined);
});

test('isProviderEnabled: undefined enables every id; a list enables exactly its members', () => {
  assert.equal(isProviderEnabled(DEFAULT_CONFIG, 'codex-cli'), true);
  assert.equal(isProviderEnabled(DEFAULT_CONFIG, 'anything'), true);
  const cfg: Config = { ...DEFAULT_CONFIG, enabledProviders: ['gemini-cli', 'claude-app'] };
  assert.equal(isProviderEnabled(cfg, 'gemini-cli'), true);
  assert.equal(isProviderEnabled(cfg, 'claude-app'), true);
  assert.equal(isProviderEnabled(cfg, 'codex-cli'), false);
  assert.equal(isProviderEnabled(cfg, ''), false);
});

// ---------------------------------------------------------------------------
// S04: per-provider defaultModel / defaultEffort
// ---------------------------------------------------------------------------

test('providerEnvKey derives SIDEQUEST_<ID>_MODEL / _EFFORT from the kebab-case id', () => {
  assert.equal(providerEnvKey('codex-cli', 'MODEL'), 'SIDEQUEST_CODEX_CLI_MODEL');
  assert.equal(providerEnvKey('gemini-cli', 'EFFORT'), 'SIDEQUEST_GEMINI_CLI_EFFORT');
  assert.equal(providerEnvKey('chatgpt-app', 'MODEL'), 'SIDEQUEST_CHATGPT_APP_MODEL');
  assert.equal(providerEnvKey('x', 'EFFORT'), 'SIDEQUEST_X_EFFORT');
});

test('SIDEQUEST_CODEX_CLI_MODEL and SIDEQUEST_GEMINI_CLI_EFFORT set the provider defaults', () => {
  const cfg = loadConfig({ SIDEQUEST_CODEX_CLI_MODEL: 'gpt-5.2-codex', SIDEQUEST_GEMINI_CLI_EFFORT: 'high' }, { knownProviderIds: IDS });
  assert.deepEqual(cfg.providers, { 'codex-cli': { defaultModel: 'gpt-5.2-codex' }, 'gemini-cli': { defaultEffort: 'high' } });
  const both = loadConfig({ SIDEQUEST_CODEX_CLI_MODEL: 'm', SIDEQUEST_CODEX_CLI_EFFORT: 'low' });
  assert.deepEqual(both.providers, { 'codex-cli': { defaultModel: 'm', defaultEffort: 'low' } });
  // Every registry id round-trips through its env key.
  for (const id of IDS) {
    assert.deepEqual(loadConfig({ [providerEnvKey(id, 'EFFORT')]: 'medium' }, { knownProviderIds: IDS }).providers, {
      [id]: { defaultEffort: 'medium' },
    });
  }
  // Other SIDEQUEST_* keys are never mistaken for provider keys.
  assert.deepEqual(loadConfig({ SIDEQUEST_CODEX_BIN: '/x/codex', SIDEQUEST_OUTPUT_CAP: '5' }).providers, {});
});

test('provider env overrides beat the file key by key and keep the file sibling key', () => {
  const file = { providers: { 'codex-cli': { defaultModel: 'file-model', defaultEffort: 'medium' }, 'gemini-cli': { defaultEffort: 'low' } } };
  assert.deepEqual(withJson(file, {}, IDS).providers, file.providers);
  assert.deepEqual(withJson(file, { SIDEQUEST_CODEX_CLI_MODEL: 'env-model' }, IDS).providers, {
    'codex-cli': { defaultModel: 'env-model', defaultEffort: 'medium' },
    'gemini-cli': { defaultEffort: 'low' },
  });
  assert.deepEqual(withJson(file, { SIDEQUEST_GEMINI_CLI_EFFORT: 'high', SIDEQUEST_GEMINI_CLI_MODEL: 'g' }, IDS).providers, {
    'codex-cli': { defaultModel: 'file-model', defaultEffort: 'medium' },
    'gemini-cli': { defaultModel: 'g', defaultEffort: 'high' },
  });
});

test('SIDEQUEST_<ID>_MODEL rejects -x, a b and empty; SIDEQUEST_<ID>_EFFORT rejects max and empty, naming the env key and the value', () => {
  for (const value of ['-x', 'a b', '', '--model', 'x'.repeat(201)]) {
    assertConfigError(
      () => loadConfig({ SIDEQUEST_CODEX_CLI_MODEL: value }),
      ['SIDEQUEST_CODEX_CLI_MODEL', value.length > 200 ? '...' : json(value)],
      ['SIDEQUEST_CODEX_CLI_MODEL'],
      `SIDEQUEST_CODEX_CLI_MODEL=${json(value.slice(0, 20))}`,
    );
  }
  for (const value of ['max', '', 'HIGH', ' low']) {
    assertConfigError(
      () => loadConfig({ SIDEQUEST_GEMINI_CLI_EFFORT: value }),
      ['SIDEQUEST_GEMINI_CLI_EFFORT', json(value), 'low, medium, high'],
      ['SIDEQUEST_GEMINI_CLI_EFFORT'],
      `SIDEQUEST_GEMINI_CLI_EFFORT=${json(value)}`,
    );
  }
});

test('a SIDEQUEST_<ID>_MODEL / _EFFORT key for an unknown id is a ConfigError naming that env key when knownProviderIds is given', () => {
  assertConfigError(
    () => loadConfig({ SIDEQUEST_NOPE_MODEL: 'm' }, { knownProviderIds: IDS }),
    ['SIDEQUEST_NOPE_MODEL', '"nope"', 'codex-cli, gemini-cli, chatgpt-app, gemini-app, claude-app'],
    ['SIDEQUEST_NOPE_MODEL', 'SIDEQUEST_CODEX_CLI_MODEL'],
  );
  assertConfigError(() => loadConfig({ SIDEQUEST_SOME_APP_EFFORT: 'low' }, { knownProviderIds: IDS }), ['SIDEQUEST_SOME_APP_EFFORT', '"some-app"']);
  assert.deepEqual(loadConfig({ SIDEQUEST_NOPE_MODEL: 'm' }).providers, { nope: { defaultModel: 'm' } }, 'accepted without knownProviderIds');
});

// ---------------------------------------------------------------------------
// S04: the shipped example and the real default reader
// ---------------------------------------------------------------------------

const EXAMPLE_URL = new URL('../examples/config.example.json', import.meta.url);

test('examples/config.example.json validates against the five registry ids and reproduces the defaults', () => {
  const text = readFileSync(EXAMPLE_URL, 'utf8');
  const file = parseConfigFile(text, '/x/config.example.json', IDS);
  assert.deepEqual(file.enabledProviders, [...IDS]);
  assert.deepEqual(
    Object.keys(JSON.parse(text) as object).sort(),
    ['askTimeoutMs', 'binDirs', 'binPaths', 'clipboard', 'enabledProviders', 'healthTimeoutMs', 'importMaxBytes', 'outputCap', 'providers'],
    'machine-independent keys only: no stateDir, no binPaths entries, no defaultModel',
  );
  assert.deepEqual(file.binPaths, {});
  assert.equal(JSON.stringify(file).includes('defaultModel'), false);

  const cfg = loadConfig({ SIDEQUEST_CONFIG: FILE }, { readFile: () => text, knownProviderIds: providerIds });
  for (const key of ['outputCap', 'healthTimeoutMs', 'healthCacheMs', 'askTimeoutMs', 'importMaxBytes', 'clipboard'] as const) {
    assert.equal(cfg[key], DEFAULT_CONFIG[key], `${key} in the example must equal the default`);
  }
  assert.deepEqual(cfg.binDirs, DEFAULT_CONFIG.binDirs);
  assert.deepEqual(cfg.binPaths, {});
  assert.equal(cfg.stateDir, undefined);
  assert.deepEqual([...providerIds], [...IDS], 'registry order');
  assert.deepEqual(cfg.enabledProviders, [...providerIds]);
  assert.deepEqual(cfg.providers, { 'codex-cli': { defaultEffort: 'medium' }, 'gemini-cli': { defaultEffort: 'medium' } });
  assert.deepEqual(cfg.configFile, { path: FILE, loaded: true });
});

test('the default reader: a temp HOME without .config yields the defaults and nothing is created', (t) => {
  const home = scratchHome(t);
  const cfg = loadConfig({ HOME: home });
  assert.deepEqual(cfg, {
    ...DEFAULT_CONFIG,
    stateDir: join(home, '.local', 'state', 'sidequest-mcp'),
    configFile: { path: join(home, '.config', 'sidequest-mcp', 'config.json'), loaded: false },
  });
  assert.deepEqual(readdirSync(home), [], 'loadConfig must not create anything under HOME');
});

test('the default reader: reads a real file through SIDEQUEST_CONFIG and reports a directory path with its errno', (t) => {
  const home = scratchHome(t);
  const path = join(home, 'config.json');
  writeFileSync(path, json({ outputCap: 5, providers: { 'codex-cli': { defaultEffort: 'low' } } }));
  const cfg = loadConfig({ SIDEQUEST_CONFIG: path, HOME: home }, { knownProviderIds: IDS });
  assert.equal(cfg.outputCap, 5);
  assert.deepEqual(cfg.providers, { 'codex-cli': { defaultEffort: 'low' } });
  assert.deepEqual(cfg.configFile, { path, loaded: true });
  assertConfigError(() => loadConfig({ SIDEQUEST_CONFIG: home }), [home, 'EISDIR'], [home]);
  assertConfigError(() => loadConfig({ SIDEQUEST_CONFIG: join(home, 'missing.json') }), ['SIDEQUEST_CONFIG', join(home, 'missing.json')]);
  assert.deepEqual(readdirSync(home), ['config.json'], 'only the test file exists');
});
