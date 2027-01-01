import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {
  MODEL_NAME_PATTERN,
  TOOL_NAMES,
  buildInstructions,
  buildToolDefinitions,
  type ToolAnnotations,
  type ToolName,
} from '../src/tools/schemas.ts';

const IDS = ['codex-cli', 'gemini-cli', 'chatgpt-app', 'gemini-app', 'claude-app'] as const;
const defs = buildToolDefinitions(IDS);

const EXPECTED_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  ask: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
  research_start: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
  research_status: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  research_result: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  research_import: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
  list_providers: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
};

interface JsonSchemaLike {
  type?: string;
  properties?: Record<string, { enum?: unknown; type?: string; description?: string; pattern?: string }>;
  required?: string[];
}

function jsonSchema(schema: z.ZodObject): JsonSchemaLike {
  return z.toJSONSchema(schema) as unknown as JsonSchemaLike;
}

test('the definition keys are exactly TOOL_NAMES, in order', () => {
  assert.deepEqual(Object.keys(defs), [...TOOL_NAMES]);
  assert.equal(TOOL_NAMES.length, 6);
});

test('every tool has its name, a title, a bounded description and the planned annotations', () => {
  for (const name of TOOL_NAMES) {
    const def = defs[name];
    assert.equal(def.name, name);
    assert.equal(typeof def.title, 'string');
    assert.ok(def.title.length > 0, `${name} needs a title`);
    assert.ok(def.description.length > 0, `${name} needs a description`);
    assert.ok(def.description.length < 4096, `${name} description must stay under 4096 chars`);
    assert.deepEqual(def.annotations, EXPECTED_ANNOTATIONS[name]);
  }
});

test('every input schema converts to a JSON Schema object with described properties', () => {
  for (const name of TOOL_NAMES) {
    const json = jsonSchema(defs[name].inputSchema);
    assert.equal(json.type, 'object', `${name} must be an object schema`);
    for (const [key, prop] of Object.entries(json.properties ?? {})) {
      assert.ok(prop.description, `${name}.${key} needs a .describe()`);
    }
  }
});

test('ask accepts a minimal call and keeps the parsed shape', () => {
  const parsed = defs.ask.inputSchema.safeParse({ provider: 'codex-cli', prompt: 'hi' });
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.data, { provider: 'codex-cli', prompt: 'hi' });

  const full = defs.ask.inputSchema.safeParse({
    provider: 'gemini-cli',
    prompt: 'hi',
    model: 'gemini-2.5-pro',
    effort: 'high',
  });
  assert.equal(full.success, true);
});

test('ask rejects malformed inputs', () => {
  const bad: Array<[string, unknown]> = [
    ['unknown provider', { provider: 'nope', prompt: 'hi' }],
    ['empty prompt', { provider: 'codex-cli', prompt: '' }],
    ['prompt over 32000 chars', { provider: 'codex-cli', prompt: 'x'.repeat(32001) }],
    ['effort outside the enum', { provider: 'codex-cli', prompt: 'hi', effort: 'max' }],
    ['an offset', { provider: 'codex-cli', prompt: 'hi', offset: 20000 }],
    ['an offset of 0', { provider: 'codex-cli', prompt: 'hi', offset: 0 }],
    ['an unknown argument', { provider: 'codex-cli', prompt: 'hi', modle: 'm' }],
    ['missing provider', { prompt: 'hi' }],
    ['missing prompt', { provider: 'codex-cli' }],
    ['non-string prompt', { provider: 'codex-cli', prompt: 42 }],
    ['empty model', { provider: 'codex-cli', prompt: 'hi', model: '' }],
    ['not an object', 'codex-cli'],
  ];
  for (const [label, input] of bad) {
    assert.equal(defs.ask.inputSchema.safeParse(input).success, false, `ask must reject: ${label}`);
  }
  assert.equal(defs.ask.inputSchema.safeParse({ provider: 'codex-cli', prompt: 'x'.repeat(32000) }).success, true);
});

test('research_start validates provider and brief', () => {
  assert.equal(defs.research_start.inputSchema.safeParse({ provider: 'chatgpt-app', brief: 'b' }).success, true);
  assert.equal(defs.research_start.inputSchema.safeParse({ provider: 'nope', brief: 'b' }).success, false);
  assert.equal(defs.research_start.inputSchema.safeParse({ provider: 'chatgpt-app', brief: '' }).success, false);
  assert.equal(defs.research_start.inputSchema.safeParse({ provider: 'chatgpt-app' }).success, false);
});

test('research_status and research_result validate jobId and offset', () => {
  assert.equal(defs.research_status.inputSchema.safeParse({ jobId: 'j' }).success, true);
  assert.equal(defs.research_status.inputSchema.safeParse({ jobId: '' }).success, false);
  assert.equal(defs.research_status.inputSchema.safeParse({ jobId: 'j'.repeat(201) }).success, false);
  assert.equal(defs.research_status.inputSchema.safeParse({}).success, false);

  assert.equal(defs.research_result.inputSchema.safeParse({ jobId: 'j', offset: 0 }).success, true);
  assert.equal(defs.research_result.inputSchema.safeParse({ jobId: 'j', offset: -1 }).success, false);
  assert.equal(defs.research_result.inputSchema.safeParse({ jobId: 'j', offset: 2.5 }).success, false);
});

test("research_import accepts jobId alone (text-or-path is the handler's rule)", () => {
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j' }).success, true);
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j', text: 'report' }).success, true);
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j', path: '/tmp/r.md', replace: true }).success, true);
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j', text: '' }).success, false);
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j', path: '' }).success, false);
  assert.equal(defs.research_import.inputSchema.safeParse({ jobId: 'j', replace: 'yes' }).success, false);
  assert.equal(defs.research_import.inputSchema.safeParse({ text: 'report' }).success, false);
});

test('list_providers accepts an empty object', () => {
  assert.equal(defs.list_providers.inputSchema.safeParse({}).success, true);
});

test('the JSON Schema of ask keeps the provider enum and the required list', () => {
  const json = jsonSchema(defs.ask.inputSchema);
  assert.deepEqual(json.properties?.provider.enum, [...IDS]);
  assert.deepEqual(json.required, ['provider', 'prompt']);
  assert.deepEqual(Object.keys(json.properties ?? {}), ['provider', 'prompt', 'model', 'effort'], 'ask has no offset');
});

test('buildInstructions names every tool and every provider id', () => {
  const text = buildInstructions({
    askProviderIds: ['codex-cli', 'gemini-cli'],
    researchProviderIds: ['chatgpt-app', 'gemini-app', 'claude-app'],
  });
  for (const name of TOOL_NAMES) {
    assert.ok(text.includes(name), `instructions must mention ${name}`);
  }
  for (const id of IDS) {
    assert.ok(text.includes(id), `instructions must mention ${id}`);
  }
  const lines = text.split('\n');
  assert.ok(lines.length >= 3 && lines.length <= 5, `expected 3 to 5 lines, got ${lines.length}`);
  assert.ok(text.includes('no API keys'));
});

test('buildInstructions copes with an empty provider list', () => {
  const text = buildInstructions({ askProviderIds: [], researchProviderIds: ['claude-app'] });
  assert.ok(text.includes('none configured'));
  assert.ok(text.includes('claude-app'));
});

test('ask model accepts CLI model names and rejects flag-like, spaced or empty values', () => {
  const accepted = ['gpt-5.2-codex', 'gemini-3-pro', 'openai/gpt-5', 'm', 'claude-opus-4.5:latest', 'a'.repeat(200)];
  for (const model of accepted) {
    const parsed = defs.ask.inputSchema.safeParse({ provider: 'codex-cli', prompt: 'hi', model });
    assert.equal(parsed.success, true, `model ${JSON.stringify(model)} must be accepted`);
    assert.equal(parsed.data?.model, model);
  }
  const rejected = ['-x', '--model', '-', 'a b', '', ' gpt', 'gpt ', 'a\nb', 'a\tb', '.hidden', '/abs', 'a;b', 'a$b', 'a"b', 'a'.repeat(201)];
  for (const model of rejected) {
    assert.equal(
      defs.ask.inputSchema.safeParse({ provider: 'codex-cli', prompt: 'hi', model }).success,
      false,
      `model ${JSON.stringify(model)} must be rejected`,
    );
  }
});

test('the model pattern is exported, anchored and refuses a leading dash', () => {
  assert.equal(MODEL_NAME_PATTERN.test('gpt-5.2-codex'), true);
  assert.equal(MODEL_NAME_PATTERN.test('-x'), false);
  assert.equal(MODEL_NAME_PATTERN.test('a b'), false);
  assert.equal(MODEL_NAME_PATTERN.test(''), false);
  assert.ok(MODEL_NAME_PATTERN.source.startsWith('^') && MODEL_NAME_PATTERN.source.endsWith('$'));
});

test('the JSON Schema of ask carries the model pattern and stays a plain object schema', () => {
  const json = jsonSchema(defs.ask.inputSchema);
  assert.equal(json.properties?.model.type, 'string');
  assert.equal(json.properties?.model.pattern, MODEL_NAME_PATTERN.source);
  assert.ok(json.properties?.model.description, 'model keeps its description');
  assert.deepEqual(json.required, ['provider', 'prompt']);
});
